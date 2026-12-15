import { EventEmitter } from "node:events";

// A tiny announcement channel between the web part (Express) and the WebSocket part.
// Events:
//   "session-ended"       -> (tokenHash)  one browser logged out
//   "user-sessions-ended" -> (userId)     "log out everywhere"
export const sessionEvents = new EventEmitter();

// Events:
//   "access-changed" -> (docId, userId)  someone's role in a document changed, or was removed
export const accessEvents = new EventEmitter();