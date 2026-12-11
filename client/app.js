import {
  createReplica, applyOp, text, applyTextChange,
  idBeforeVisibleIndex, visibleIndexAfterId,
} from "/core/crdt.js";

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

  // Remember which letters my cursor / selection are attached to.
  const startAnchor = idBeforeVisibleIndex(replica, box.selectionStart);
  const endAnchor = idBeforeVisibleIndex(replica, box.selectionEnd);

  if (message.type === "snapshot") {
    replica.doc = message.doc;
  } else {
    applyOp(replica, message);
  }
  box.value = text(replica);

  // Put the cursor / selection back next to those same letters.
  box.setSelectionRange(
    visibleIndexAfterId(replica, startAnchor),
    visibleIndexAfterId(replica, endAnchor)
  );
};

box.addEventListener("input", () => {
  const ops = applyTextChange(replica, box.value);
  for (const op of ops) {
    ws.send(JSON.stringify(op));
  }
});