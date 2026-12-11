import { createReplica, applyOp, text, applyTextChange } from "/core/crdt.js";

const docId = new URLSearchParams(location.search).get("doc") || "default";
const userId = "user-" + Math.random().toString(36).slice(2, 8);
const replica = createReplica(userId);

const box = document.getElementById("box");
const status = document.getElementById("status");

const ws = new WebSocket(`ws://${location.host}/?doc=${encodeURIComponent(docId)}`);

ws.onopen = () => {
  status.textContent = `connected to "${docId}" as ${userId}`;
  box.disabled = false;
};

ws.onclose = () => {
  status.textContent = "disconnected";
  box.disabled = true;
};

ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.type === "snapshot") {
    replica.doc = message.doc;
  } else {
    applyOp(replica, message);
  }
  box.value = text(replica);
};

box.addEventListener("input", () => {
  const ops = applyTextChange(replica, box.value);
  for (const op of ops) {
    ws.send(JSON.stringify(op));
  }
});