//! Loopback-only adapter for test/bridge-contract.test.mjs.
use axum::{Json, routing::post};
use bezbrowser_bridge::Bridge;
use serde_json::{Value, json};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let bridge = Bridge::new(std::env::var("DEVICE_KEY").unwrap());
    let app = bridge.clone().router().route(
        "/",
        post(move |Json(request): Json<Value>| async move {
            Json(if request.is_null() {
                json!(bridge.list().await)
            } else {
                bridge.command(request).await.unwrap_or_else(|err| err)
            })
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    println!("{}", listener.local_addr().unwrap());
    axum::serve(listener, app).await.unwrap();
}
