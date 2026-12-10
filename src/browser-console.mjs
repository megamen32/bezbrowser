#!/usr/bin/env node
import repl from 'node:repl';
import {parseArgs} from 'node:util';
import {loadConfig} from './server.mjs';
import {connectBrowser} from './browser-sdk.mjs';

const {values}=parseArgs({options:{config:{type:'string'},url:{type:'string'},browser:{type:'string'},help:{type:'boolean'}}});
if(values.help||!values.config){
  console.log('Usage: bezbrowser-console --config /private/config.json [--url https://host/mcp] [--browser exact-profile-id]\nPersistent trusted JavaScript console. Reuse browser/tab/locator variables; top-level await works. Credentials are read from the private server config, never from command-line arguments.');
  if(!values.help)process.exitCode=1;
}else{
  const config=loadConfig(values.config);
  const endpoint=values.url??(config.publicUrl?new URL(config.mcpPath,config.publicUrl).href:`http://127.0.0.1:${config.port}${config.mcpPath}`);
  const connection=await connectBrowser({url:endpoint,token:config.bearerToken,browserId:values.browser});
  console.log('BezBrowser 0.4.0 — browser is ready. Example: const tab = await browser.tabs.new("https://example.com");');
  console.log('This is a local Node.js console for trusted operator scripts. Use .exit to disconnect.');
  const session=repl.start({prompt:'bez> ',useGlobal:false});session.context.browser=connection.browser;
  session.on('reset',context=>{context.browser=connection.browser;});
  session.on('exit',()=>{void connection.close();});
}
