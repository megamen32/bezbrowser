export const CONTROL_TOOL_OPERATIONS = {
  browser_navigation: 'navigation.go', browser_tab_mark: 'session.mark',
  browser_takeover: 'session.takeover', browser_resume: 'session.resume',
  browser_policy: 'policy.manage', browser_auth: 'auth.manage', browser_chat: 'chat.manage',
};

export function controlToolDefinitions({tool, tabSchema, schema, browserProperty}) {
  const profile = properties => schema({...browserProperty, requestId:{type:'string'}, timeoutMs:{type:'integer',minimum:1}, ...properties});
  return [
    tool('browser_navigation', 'Go back, forward or reload an owned tab. This dispatches once; use browser_wait for load/URL synchronization.', tabSchema({
      action:{type:'string',enum:['back','forward','reload']}, ignoreCache:{type:'boolean'},
    },['action'])),
    tool('browser_tab_mark', 'Keep an owned tab as a deliverable or handoff. Marks are scoped to this agent session.', tabSchema({
      status:{type:'string',enum:['deliverable','handoff','temporary','user']},
    },['status'])),
    tool('browser_takeover', 'Pause automation, bring this tab to the user and release its lease. The user resumes explicitly in the sidepanel.', tabSchema({
      reason:{type:'string',maxLength:500},
    })),
    tool('browser_resume', 'Reclaim a handed-off tab after the user resumes it. Never overrides a user pause.', tabSchema()),
    tool('browser_session_finalize', 'Finish one explicit agent session: close its temporary tabs, release user/deliverable tabs, retain handoff metadata. Never touches other sessions.',
      schema({...browserProperty,sessionId:{type:'string',minLength:1},requestId:{type:'string'},timeoutMs:{type:'integer',minimum:1}},['sessionId'])),
    tool('browser_policy', 'Read or update explicit origin/operation policy. Default remains allow for compatibility. Deny rules are enforced by the extension.', profile({
      action:{type:'string',enum:['get','set'],default:'get'},
      policy:{type:'object',properties:{version:{type:'integer',const:1},defaultDecision:{enum:['allow','deny']},rules:{type:'array',maxItems:100,items:{type:'object',properties:{origin:{type:'string'},decision:{enum:['allow','deny']},operations:{type:'array',items:{type:'string'}}},required:['origin','decision'],additionalProperties:false}},operations:{type:'object',additionalProperties:{enum:['allow','deny']}}},additionalProperties:false},
    })),
    tool('browser_auth', 'Request secure user credential entry in the extension, inspect its nonsecret status, then apply once to the same origin/document/lease. Credentials never enter the agent response.', tabSchema({
      action:{type:'string',enum:['request','status','apply','cancel']},requestId:{type:'string'},
      credentialId:{type:'string'},usernameSelector:{type:'string'},passwordSelector:{type:'string'},
      label:{type:'string',maxLength:200},submit:{type:'boolean',default:false},
    },['action'])),
    { ...tool('browser_chat', 'Read, claim or answer sidepanel requests. Subscribe to the chat inbox resource for changes. Use includeContent:false on poll/claim and get for bounded content chunks. Short synchronous operations; no Tasks capability needed. Ownership comes from the authenticated server.', profile({
      action:{type:'string',enum:['poll','wait','claim','get','reply','cancel'],default:'poll',description:'wait: answers once a request is pending in any connected browser, with metadata only; needs no browserId.'},
      waitMs:{type:'integer',minimum:0,maximum:25000,default:25000,description:'How long wait may last; an empty list then.'},
      messageId:{type:'string',minLength:1,maxLength:128},text:{type:'string',maxLength:50000},tabId:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100,default:20},
      includeContent:{type:'boolean',default:true,description:'False returns bounded request metadata on poll/claim. Legacy default includes text/context.'},
      offset:{type:'integer',minimum:0,description:'Byte offset for get; assemble decoded base64 bytes before UTF-8/JSON decoding.'},
      maxBytes:{type:'integer',minimum:1,maximum:16384,default:16384,description:'Maximum raw bytes in one get chunk. Only the claiming principal may read.'},
      replyId:{type:'string',minLength:1,maxLength:128,description:'Stable logical response ID for idempotent reply recovery.'},
    })), taskSupport:'forbidden' },
  ];
}
