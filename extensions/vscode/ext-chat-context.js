'use strict';
// Shared by the chat's handler modules (ext-chat-*.js), which take the chat's state as `chat` (live getters
// on cmdOpenChat's values, `chat.host` on extension.js's) and the handler's values as `ui`.

// What a handler returns when the message goes on to the next handlers, as when its block in the chain
// ended without returning.
const CHAT_NEXT = Symbol('chat.next');

module.exports = { CHAT_NEXT };
