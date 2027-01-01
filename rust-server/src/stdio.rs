//! Stdio I/O adapter. The MCP daemon, not this client, owns browser state.

use crate::stdio_wire::{
    self as wire, BodyKind, Call, Dispatch, Event, Input, Lines, MAX_FRAME, MAX_INPUT, MAX_PENDING,
};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Response, Url};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    io::{self, BufRead, Write},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
    task::{AbortHandle, Id, JoinSet},
};

type IncomingLine = io::Result<Result<Vec<u8>, ()>>;

fn read_input(mut reader: impl BufRead, tx: mpsc::Sender<IncomingLine>) {
    let mut lines = Lines::new(MAX_INPUT);
    loop {
        let bytes = match reader.fill_buf() {
            Ok([]) => {
                if let Some(line) = lines.eof() {
                    let _ = tx.blocking_send(Ok(line));
                }
                return;
            }
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                let _ = tx.blocking_send(Err(error));
                return;
            }
        };
        let (used, line) = lines.push(bytes);
        reader.consume(used);
        if let Some(line) = line
            && tx.blocking_send(Ok(line)).is_err()
        {
            return;
        }
    }
}

struct Frame {
    bytes: Vec<u8>,
    written: Option<oneshot::Sender<()>>,
    _budget: OwnedSemaphorePermit,
}

fn write_output(mut writer: impl Write, mut rx: mpsc::Receiver<Frame>) -> io::Result<()> {
    while let Some(frame) = rx.blocking_recv() {
        // A cancelled SSE/read task drops the acknowledgement receiver. If
        // nothing has been written yet, no stale frame goes to the client.
        if frame
            .written
            .as_ref()
            .is_some_and(oneshot::Sender::is_closed)
        {
            continue;
        }
        writer.write_all(&frame.bytes)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        if let Some(written) = frame.written {
            let _ = written.send(());
        }
    }
    Ok(())
}

#[derive(Clone)]
struct Output {
    tx: mpsc::Sender<Frame>,
    budget: Arc<Semaphore>,
    overflow: Arc<Notify>,
}

impl Output {
    fn enqueue(&self, value: &Value, written: Option<oneshot::Sender<()>>) {
        let bytes = serde_json::to_vec(value).expect("a JSON value is serializable");
        let budget = u32::try_from(bytes.len() + 1)
            .ok()
            .and_then(|len| self.budget.clone().try_acquire_many_owned(len).ok());
        if let Some(budget) = budget {
            if self
                .tx
                .try_send(Frame {
                    bytes,
                    written,
                    _budget: budget,
                })
                .is_ok()
            {
                return;
            }
        }
        self.overflow.notify_one();
    }

    async fn emit(&self, value: &Value) -> Result<()> {
        let (written, delivered) = oneshot::channel();
        self.enqueue(value, Some(written));
        delivered.await.context("MCP stdio output closed")
    }
}

#[derive(Clone)]
struct Forwarder {
    http: Client,
    endpoint: Url,
    token: Arc<str>,
    client: Arc<str>,
    session: Arc<str>,
    legacy_version: Arc<Mutex<Option<String>>>,
    output: Output,
}

impl Forwarder {
    async fn emit(&self, value: &Value) -> Result<()> {
        if let Some(version) = value["result"]["protocolVersion"].as_str() {
            *self.legacy_version.lock().unwrap() = Some(version.into());
        }
        self.output.emit(value).await
    }

    async fn events(&self, res: &mut Response) -> Result<()> {
        let mut lines = Lines::new(MAX_FRAME + b"data: \r".len());
        let mut event = Event::default();
        while let Some(chunk) = res
            .chunk()
            .await
            .context("MCP response stream interrupted")?
        {
            let mut chunk = chunk.as_ref();
            while !chunk.is_empty() {
                let (used, line) = lines.push(chunk);
                chunk = &chunk[used..];
                if let Some(line) = line {
                    let line =
                        line.map_err(|()| anyhow::anyhow!("MCP response frame exceeds 64 MiB"))?;
                    if let Some(data) = event.line(&line, MAX_FRAME)? {
                        let value = wire::response(&data).context("invalid MCP event")?;
                        self.emit(&value).await?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn exchange(&self, request: &Value, shared: bool) -> Result<()> {
        let headers = wire::request_headers(
            request,
            self.legacy_version.lock().unwrap().as_deref(),
            shared,
            &self.client,
            &self.session,
        )
        .context("invalid MCP request headers")?;
        let mut res = self
            .http
            .post(self.endpoint.clone())
            .headers(headers)
            .bearer_auth(&*self.token)
            .body(request.to_string())
            .send()
            .await
            // Do not leak credentials or URL query parameters in errors on stdout.
            .map_err(|_| anyhow::anyhow!("Cannot reach bezbrowser daemon"))?;
        let status = res.status().as_u16();
        let mime = res
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .unwrap_or_default();
        match wire::body_kind(status, mime) {
            BodyKind::Empty => Ok(()),
            BodyKind::Events => self.events(&mut res).await,
            BodyKind::Json => {
                let mut data = Vec::new();
                while let Some(chunk) = res.chunk().await.context("MCP response interrupted")? {
                    ensure!(
                        chunk.len() <= MAX_FRAME - data.len(),
                        "MCP response frame exceeds 64 MiB"
                    );
                    data.extend_from_slice(&chunk);
                }
                match wire::response(&data) {
                    Some(value) => self.emit(&value).await,
                    None => bail!("{}", wire::daemon_error(status)),
                }
            }
        }
    }

    async fn forward(&self, call: Call, shared: bool) {
        if let Err(error) = self.exchange(&call.message, shared).await
            && let Some(id) = call.message.get("id")
        {
            let _ = self
                .output
                .emit(&wire::error(id, -32000, error.to_string()))
                .await;
        }
    }
}

#[derive(Default)]
struct Jobs {
    tasks: JoinSet<()>,
    active: HashMap<Id, (Option<String>, AbortHandle)>,
    tools: VecDeque<(Call, bool)>,
    tool: Option<Id>,
}

impl Jobs {
    fn start(&mut self, forwarder: &Forwarder, call: Call, shared: bool) {
        let serial = call.serial;
        let key = call.key.clone();
        let connection = forwarder.clone();
        let handle = self
            .tasks
            .spawn(async move { connection.forward(call, shared).await });
        let id = handle.id();
        self.active.insert(id, (key, handle));
        if serial {
            self.tool = Some(id);
        }
    }

    fn finish(&mut self, forwarder: &Forwarder, id: Id) {
        self.active.remove(&id);
        if self.tool == Some(id) {
            self.tool = None;
            if let Some((call, shared)) = self.tools.pop_front() {
                self.start(forwarder, call, shared);
            }
        }
    }
}

pub async fn run(endpoint: Url, bearer: String, client: String, session: String) -> Result<()> {
    let http = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .build()?;
    let (in_tx, mut input) = mpsc::channel(8);
    let (out_tx, out_rx) = mpsc::channel(MAX_PENDING);
    let (writer_done, mut writer) = oneshot::channel();
    let output = Output {
        tx: out_tx,
        budget: Arc::new(Semaphore::new(MAX_FRAME + 1)),
        overflow: Arc::new(Notify::new()),
    };
    let forwarder = Forwarder {
        http,
        endpoint,
        token: bearer.into(),
        client: client.into(),
        session: session.into(),
        legacy_version: Default::default(),
        output: output.clone(),
    };
    // These are detached I/O threads, not Tokio blocking tasks that would hold
    // runtime shutdown hostage if the parent stops reading or keeps stdin open.
    std::thread::Builder::new()
        .name("mcp-stdin".into())
        .spawn(move || {
            read_input(io::stdin().lock(), in_tx);
        })?;
    std::thread::Builder::new()
        .name("mcp-stdout".into())
        .spawn(move || {
            let _ = writer_done.send(write_output(io::stdout().lock(), out_rx));
        })?;

    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut jobs = Jobs::default();
    let mut shared = false;
    loop {
        let line = tokio::select! {
            _ = term.recv() => return Ok(()),
            interrupt = tokio::signal::ctrl_c() => return interrupt.map_err(Into::into),
            _ = output.overflow.notified() => bail!("MCP stdio output buffer exceeded; reconnect and reconcile current state"),
            done = &mut writer => return match done? {
                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(()),
                result => result.map_err(Into::into),
            },
            Some(job) = jobs.tasks.join_next_with_id(), if !jobs.tasks.is_empty() => {
                match job {
                    Ok((id, ())) => jobs.finish(&forwarder, id),
                    Err(error) if error.is_cancelled() => jobs.finish(&forwarder, error.id()),
                    Err(error) => return Err(error.into()),
                }
                continue;
            }
            line = input.recv() => match line {
                Some(line) => line?,
                None => return Ok(()),
            }
        };
        match wire::parse(line) {
            Input::Ignore => {}
            Input::Reject(error) => output.enqueue(&error, None),
            Input::Cancel(key) => {
                if let Some((_, handle)) =
                    jobs.active.values().find(|(k, _)| k.as_ref() == Some(&key))
                {
                    handle.abort();
                } else if let Some(index) = jobs
                    .tools
                    .iter()
                    .position(|(call, _)| call.key.as_ref() == Some(&key))
                {
                    jobs.tools.remove(index);
                }
            }
            Input::Forward(call) => {
                let duplicate = call.key.as_ref().is_some_and(|key| {
                    jobs.active.values().any(|(k, _)| k.as_ref() == Some(key))
                        || jobs.tools.iter().any(|(c, _)| c.key.as_ref() == Some(key))
                });
                match wire::dispatch(
                    &call,
                    duplicate,
                    jobs.active.len() + jobs.tools.len(),
                    jobs.tool.is_some(),
                ) {
                    Dispatch::Duplicate => output.enqueue(
                        &wire::error(
                            &call.message["id"],
                            -32600,
                            "Duplicate in-flight request ID",
                        ),
                        None,
                    ),
                    Dispatch::Full => bail!("MCP stdio pending request limit exceeded"),
                    action => {
                        shared = call.shared.unwrap_or(shared);
                        match action {
                            Dispatch::Queue => jobs.tools.push_back((call, shared)),
                            _ => jobs.start(&forwarder, call, shared),
                        }
                    }
                }
            }
        }
    }
}
