import {
  createReplica, receiveOp, mergeSnapshot, text, applyTextChange,
  idBeforeVisibleIndex, visibleIndexAfterId,
} from "/core/crdt.js";
import { loadCopy, saveCopy, deleteCopy, clearAllCopies } from "/client/localstore.js";

const docId = new URLSearchParams(location.search).get("doc");
if (!docId) {
  location.href = "/"; // no document chosen: go to the list
}
let userId = null;   // set once we know who is logged in: "<user number>:<random per tab>"
let myPrefix = null; // "<user number>:" - the server only accepts new letters that start with it
let replica = null;
let role = null;     // "owner", "editor" or "viewer" (the server tells us)

const box = document.getElementById("box");
const status = document.getElementById("status");
const who = document.getElementById("who");
const titleElement = document.getElementById("title");

let ws = null;
let retryDelay = 500;

// ---------- offline editing ----------
// Every change I make goes into the "outbox" first and is sent from there. When the
// connection is down, changes simply wait in the outbox (and in the saved local copy).
let outbox = [];              // ops that have not been sent yet, in order
let connection = "connecting"; // "connecting" | "loading" | "online" | "offline"
let connectionReady = false;   // true once this connection delivered its snapshot
let hasBaseline = false;       // do I have a copy of the document to edit (saved or from the server)?
let removed = false;           // access to this document ended
let loggingOut = false;        // stops saving once the local copies are being wiped
let retryNote = "";
let saveTimer = null;
let drainTimer = null;

// Sending is paced so that even a huge offline edit never hits the server's rate limit
// (server: burst 10,000 then 200 per second; we stay well below that).
const SEND_BURST = 3000;       // this many ops may go out at once...
const SEND_PER_SECOND = 150;   // ...then about this many per second
const SEND_TICK_MS = 50;
let sendTokens = SEND_BURST;
let lastRefill = Date.now();

function updateStatus() {
  if (removed) {
    return;
  }
  status.dataset.state = connection; // the page colours the status line by this (see style.css)
  const waiting = outbox.length;
  const changes = `${waiting} change${waiting === 1 ? "" : "s"}`;
  if (connection === "connecting") {
    status.textContent = "connecting...";
  } else if (connection === "loading") {
    status.textContent = "connected, loading the document...";
  } else if (connection === "offline") {
    if (role === "viewer") {
      status.textContent = `disconnected, retrying${retryNote}...`;
    } else if (waiting > 0) {
      status.textContent = `disconnected, retrying${retryNote}... ${changes} saved on this device, they will sync when you are back`;
    } else if (hasBaseline) {
      status.textContent = `disconnected, retrying${retryNote}... you can keep typing, changes sync later`;
    } else {
      status.textContent = `disconnected, retrying${retryNote}...`;
    }
  } else if (role === "viewer") {
    status.textContent = "connected (read-only: you can view this document, not edit it)";
  } else if (waiting > 0) {
    status.textContent = `connected as ${role}, syncing ${changes}...`;
  } else {
    status.textContent = `connected as ${role} (${userId})`;
  }
}

// Send what the outbox holds, as fast as the pacing allows.
function drain() {
  clearTimeout(drainTimer);
  drainTimer = null;
  if (!ws || ws.readyState !== WebSocket.OPEN || !connectionReady) {
    return;
  }
  const now = Date.now();
  sendTokens = Math.min(SEND_BURST, sendTokens + ((now - lastRefill) / 1000) * SEND_PER_SECOND);
  lastRefill = now;

  const count = Math.min(outbox.length, Math.floor(sendTokens), 300);
  for (const op of outbox.splice(0, count)) {
    ws.send(JSON.stringify(op));
  }
  sendTokens -= count;

  if (outbox.length > 0) {
    drainTimer = setTimeout(drain, SEND_TICK_MS);
  } else {
    scheduleSave();       // everything is sent: store the "nothing unsynced" state
    scheduleCursorSend(); // my cursor may now point at letters the server has
  }
  updateStatus();
}

function queueLocalOps(ops) {
  for (const op of ops) {
    outbox.push(op);
  }
  drain();
  updateStatus();
  scheduleSave();
}

// Keep a copy of the document in this browser (at most about once a second).
function scheduleSave() {
  if (saveTimer === null && !loggingOut) {
    saveTimer = setTimeout(saveNow, 1000);
  }
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (loggingOut || removed || !replica || !hasBaseline || !myPrefix) {
    return;
  }
  saveCopy(myNumber, docId, replica.doc, outbox.length);
}

// Leaving with changes that never reached the server? Let the browser ask first.
window.addEventListener("beforeunload", (event) => {
  saveNow();
  if (outbox.length > 0 && !loggingOut) {
    event.preventDefault();
    event.returnValue = "";
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    saveNow();
  }
});

// ---------- who is here, and where their cursors are ----------
// Presence is temporary. The server tells us who is in this document; we draw a chip
// per person and a coloured cursor per person inside the text box.
const people = document.getElementById("people");
const caretLayer = document.getElementById("carets");
const peers = new Map();   // connection label -> { user, name, at, movedAt }
let myNumber = null;       // my user id, to recognise my own other tabs
let presenceReady = false; // true after the snapshot: from then on I may send my cursor
let lastSentKey = null;    // the last cursor position I sent (as text), to avoid repeats
let cursorTimer = null;
let drawQueued = false;
let labelTimer = null;

const LABEL_SHOW_MS = 3000; // a name flag shows this long after its owner moved

function colorOf(user) {
  const number = Number(user);
  return Number.isFinite(number) ? `hsl(${(number * 137) % 360} 70% 38%)` : "hsl(0 0% 40%)";
}

function setPeer(message) {
  if (typeof message.key !== "string" || typeof message.user !== "string" || typeof message.name !== "string") {
    return;
  }
  const at = message.at; // an id, null (start of text) or missing (position not known yet)
  const validAt = at === undefined || at === null || (Array.isArray(at) && at.length === 2);
  peers.set(message.key, {
    user: message.user,
    name: message.name,
    at: validAt ? at : undefined,
    movedAt: Date.now(),
  });
}

function drawPeople() {
  // One chip per person (not per tab). Names go in with textContent, never as HTML.
  const byUser = new Map();
  for (const peer of peers.values()) {
    byUser.set(peer.user, peer);
  }
  people.replaceChildren();
  if (byUser.size === 0) {
    people.textContent = "Only you are here.";
    return;
  }
  for (const [user, peer] of byUser) {
    const chip = document.createElement("span");
    const dot = document.createElement("span");
    dot.textContent = "\u25CF ";
    dot.style.color = colorOf(user);
    dot.style.marginRight = "0";
    chip.append(dot, user === myNumber ? `${peer.name} (you, in another tab)` : peer.name);
    people.append(chip);
  }
}

// A hidden copy of the text box, used only to measure where a letter position lands on
// screen (same font, same width, same wrapping).
const mirror = document.createElement("div");
mirror.style.cssText =
  "position:absolute; visibility:hidden; left:-9999px; top:0; border:0; box-sizing:border-box;" +
  "white-space:pre-wrap; overflow-wrap:break-word;";
document.body.append(mirror);

function drawCarets() {
  drawQueued = false;
  caretLayer.replaceChildren();
  if (!replica) {
    return;
  }
  const entries = [];
  for (const peer of peers.values()) {
    if (peer.at !== undefined) {
      const index = Math.min(visibleIndexAfterId(replica, peer.at), box.value.length);
      entries.push({ peer, index });
    }
  }
  if (entries.length === 0) {
    return;
  }
  entries.sort((a, b) => a.index - b.index);

  // Copy the look of the text box onto the mirror, then lay out the text with an invisible
  // marker at every cursor position. One layout answers for all cursors.
  const look = getComputedStyle(box);
  for (const name of [
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "tabSize", "wordSpacing",
  ]) {
    mirror.style[name] = look[name];
  }
  mirror.style.width = `${box.clientWidth}px`; // clientWidth leaves out the scrollbar, like the real text area
  mirror.replaceChildren();
  const value = box.value;
  let done = 0;
  for (const entry of entries) {
    mirror.append(document.createTextNode(value.slice(done, entry.index)));
    entry.marker = document.createElement("span");
    entry.marker.textContent = "\u200b";
    mirror.append(entry.marker);
    done = entry.index;
  }
  mirror.append(document.createTextNode(value.slice(done) + "\u200b"));

  caretLayer.style.left = `${box.offsetLeft + box.clientLeft}px`;
  caretLayer.style.top = `${box.offsetTop + box.clientTop}px`;
  caretLayer.style.width = `${box.clientWidth}px`;
  caretLayer.style.height = `${box.clientHeight}px`;

  let nextLabelChange = Infinity;
  for (const { peer, marker } of entries) {
    const left = marker.offsetLeft - box.scrollLeft;
    const top = marker.offsetTop - box.scrollTop;
    const height = marker.offsetHeight;
    if (top + height < 0 || top > box.clientHeight) {
      continue; // scrolled out of view
    }
    const color = colorOf(peer.user);
    const caret = document.createElement("div");
    caret.className = "caret";
    caret.style.cssText = `left:${left}px; top:${top}px; height:${height}px; background:${color};`;

    const age = Date.now() - peer.movedAt;
    if (age < LABEL_SHOW_MS) {
      const label = document.createElement("div");
      label.className = "caretName";
      label.textContent = peer.name;
      label.style.background = color;
      // below the line, or above it when there is no room below
      label.style.top = top + height + 14 > box.clientHeight ? "-14px" : `${height}px`;
      caret.append(label);
      nextLabelChange = Math.min(nextLabelChange, LABEL_SHOW_MS - age);
    }
    caretLayer.append(caret);
  }

  // Redraw when the first visible name flag is due to disappear.
  clearTimeout(labelTimer);
  if (nextLabelChange !== Infinity) {
    labelTimer = setTimeout(queueDraw, nextLabelChange + 50);
  }
}

function queueDraw() {
  if (!drawQueued) {
    drawQueued = true;
    requestAnimationFrame(drawCarets);
  }
}

function clearPeers() {
  peers.clear();
  drawPeople();
  queueDraw();
}

// Sending my own cursor: where is it, as "the letter just before it"?
function currentAnchor() {
  const index = box.selectionDirection === "backward" ? box.selectionStart : box.selectionEnd;
  return idBeforeVisibleIndex(replica, index);
}

function sendCursor() {
  // Only while I am actually using the box, so a person who is just looking
  // does not show a cursor at a random spot.
  if (!presenceReady || !replica || !ws || ws.readyState !== WebSocket.OPEN || document.activeElement !== box) {
    return;
  }
  if (outbox.length > 0) {
    return; // the cursor may point at letters the server does not have yet; drain() calls us again
  }
  const at = currentAnchor();
  const key = JSON.stringify(at);
  if (key === lastSentKey) {
    return;
  }
  lastSentKey = key;
  ws.send(JSON.stringify({ type: "cursor", at }));
}

// At most about 10 cursor messages per second, however fast the cursor moves.
function scheduleCursorSend() {
  if (cursorTimer === null) {
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      sendCursor();
    }, 100);
  }
}

for (const eventName of ["keyup", "mouseup", "select", "focus", "selectionchange"]) {
  box.addEventListener(eventName, scheduleCursorSend);
}
document.addEventListener("selectionchange", scheduleCursorSend);
box.addEventListener("scroll", queueDraw);
new ResizeObserver(queueDraw).observe(box);

function connect() {
  // On an https page the browser only allows secure WebSockets (wss://).
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${scheme}://${location.host}/?doc=${encodeURIComponent(docId)}`);
  ws = socket;

  socket.onopen = () => {
    retryDelay = 500;
    connection = "loading";
    updateStatus();
  };

  socket.onclose = async (event) => {
    connection = "offline";
    connectionReady = false;
    presenceReady = false;
    clearPeers();
    // The box stays usable (offline editing). Only when my access or login changed is it
    // locked until the server tells me what I am allowed to do now.
    if (event.code === 4401 || event.code === 4403) {
      box.disabled = true;
    }
    if (event.code === 4429) {
      retryDelay = Math.max(retryDelay, 5000); // we were sending too much: wait before coming back
    }
    // Did we lose the connection, or did our login / our access end?
    try {
      const me = await fetch("/api/me");
      if (me.status === 401) {
        location.href = "/client/login.html";
        return;
      }
      const doc = await fetch(`/api/documents/${encodeURIComponent(docId)}`);
      if (doc.status === 404) {
        removed = true;
        outbox = [];
        box.disabled = true;
        await deleteCopy(myNumber, docId); // the saved copy must not outlive the access
        titleElement.textContent = "Access removed";
        status.dataset.state = "error";
        status.textContent = "You no longer have access to this document.";
        return; // do not keep retrying
      }
    } catch {
      // server unreachable: fall through and retry
    }
    retryNote = ` in ${retryDelay / 1000}s`;
    updateStatus();
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  };

  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);

    // Presence messages never touch the document.
    if (message.type === "presence-list") {
      peers.clear();
      for (const person of message.people) {
        setPeer(person);
      }
      drawPeople();
      queueDraw();
      return;
    }
    if (message.type === "presence") {
      setPeer(message);
      drawPeople();
      queueDraw();
      return;
    }
    if (message.type === "presence-left") {
      peers.delete(message.key);
      drawPeople();
      queueDraw();
      return;
    }

    // Remember which letters my cursor / selection are attached to.
    const startAnchor = idBeforeVisibleIndex(replica, box.selectionStart);
    const endAnchor = idBeforeVisibleIndex(replica, box.selectionEnd);

    if (message.type === "snapshot") {
      role = message.role;
      box.readOnly = role === "viewer";
      box.placeholder = role === "viewer" ? "This document is empty." : "Start typing...";
      if (role === "viewer") {
        // A viewer never writes: take the server's copy as it is (nothing to merge or re-send).
        replica.doc = message.doc;
        replica.pending = [];
        outbox = [];
      } else {
        // Merge (do not replace). Whatever the server is missing becomes the outbox: that
        // covers edits made offline, also those from before a refresh (loaded from the saved copy).
        // Only letters I wrote myself are re-sent (the server rejects other people's ids);
        // their authors re-send them when they reconnect.
        const missing = mergeSnapshot(replica, message.doc);
        outbox = missing.filter((op) => op.type === "remove" || op.id[0].startsWith(myPrefix));
      }
      connection = "online";
      connectionReady = true;
      hasBaseline = true;
      box.disabled = false;
      sendTokens = SEND_BURST;
      lastRefill = Date.now();
      drain();
      scheduleSave();
    } else {
      receiveOp(replica, message);
      scheduleSave();
    }
    box.value = text(replica);

    // Put the cursor / selection back next to those same letters.
    box.setSelectionRange(
      visibleIndexAfterId(replica, startAnchor),
      visibleIndexAfterId(replica, endAnchor)
    );

    if (message.type === "snapshot") {
      presenceReady = true;  // from now on my cursor may be sent
      lastSentKey = null;
      scheduleCursorSend();
      updateStatus();
    }
    queueDraw(); // other people's cursors move with the text
  };
}

box.addEventListener("input", () => {
  if (!replica || role === "viewer") {
    return;
  }
  // The change is applied to my copy right away; the ops go into the outbox, which sends
  // them now if connected, or keeps them until the connection is back.
  queueLocalOps(applyTextChange(replica, box.value));
});

// ---- who is logged in? (the server decides; the page just asks)
async function logOut(path) {
  if (outbox.length > 0 &&
      !confirm(`${outbox.length} of your changes have not reached the server yet. Logging out deletes the copy saved on this device, so they would be lost. Log out anyway?`)) {
    return;
  }
  loggingOut = true;
  try {
    await fetch(path, { method: "POST" });
  } finally {
    await clearAllCopies(); // nobody else using this browser may read your documents
    location.href = "/client/login.html";
  }
}
document.getElementById("logout").onclick = () => logOut("/api/logout");
document.getElementById("logoutAll").onclick = () => logOut("/api/logout-all");

// ---- sharing panel (only the owner sees it; the server checks every request anyway)
const sharePanel = document.getElementById("sharePanel");
const membersList = document.getElementById("members");
const shareMessage = document.getElementById("shareMessage");

async function shareRequest(method, path, body) {
  const response = await fetch(`/api/documents/${encodeURIComponent(docId)}/members${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || "Something went wrong.");
  }
  return data;
}

async function showMembers() {
  const { members } = await shareRequest("GET", "");
  membersList.replaceChildren();
  if (members.length === 0) {
    const item = document.createElement("li");
    item.textContent = "Not shared with anyone yet.";
    membersList.append(item);
  }
  for (const member of members) {
    const item = document.createElement("li");
    item.append(`${member.name} (${member.email}) `);

    const select = document.createElement("select");
    for (const [value, label] of [["editor", "can edit"], ["viewer", "can view"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = member.role === value;
      select.append(option);
    }
    select.onchange = () => changeShare(() => shareRequest("PUT", "", { email: member.email, role: select.value }));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.onclick = () => changeShare(() => shareRequest("DELETE", `/${member.userId}`));

    item.append(select, " ", remove);
    membersList.append(item);
  }
}

async function changeShare(action) {
  shareMessage.textContent = "";
  try {
    await action();
  } catch (error) {
    shareMessage.textContent = error.message;
  }
  try {
    await showMembers();
  } catch {
    shareMessage.textContent = "Could not load the sharing list.";
  }
}

document.getElementById("shareForm").onsubmit = async (event) => {
  event.preventDefault();
  const emailInput = document.getElementById("shareEmail");
  await changeShare(() =>
    shareRequest("PUT", "", { email: emailInput.value, role: document.getElementById("shareRole").value })
  );
  if (shareMessage.textContent === "") {
    emailInput.value = "";
  }
};

async function start() {
  if (!docId) {
    return;
  }
  try {
    const response = await fetch("/api/me");
    if (response.status === 401) {
      location.href = "/client/login.html";
      return;
    }
    const data = await response.json();
    who.textContent = `${data.user.name} (${data.user.email})`;

    // May I open this document? The server answers 404 for "not yours" and "does not exist".
    const docResponse = await fetch(`/api/documents/${encodeURIComponent(docId)}`);
    if (!docResponse.ok) {
      titleElement.textContent = "Document not found";
      status.dataset.state = "error";
      status.textContent = "This document does not exist, or you do not have access to it.";
      return;
    }
    const doc = (await docResponse.json()).document;
    titleElement.textContent = doc.title;
    document.title = `${doc.title} - Collab Editor`;
    role = doc.role;
    if (doc.role === "owner") {
      sharePanel.hidden = false;
      changeShare(async () => {}); // loads the members list
    }

    myNumber = String(data.user.id);
    myPrefix = `${data.user.id}:`;
    userId = myPrefix + Math.random().toString(36).slice(2, 8);
    replica = createReplica(userId);
    box.readOnly = role === "viewer";
    box.placeholder = role === "viewer" ? "This document is empty." : "Start typing...";

    // Changes saved on this device earlier (maybe made offline)? Show them right away.
    const saved = await loadCopy(myNumber, docId);
    if (saved) {
      replica.doc = saved;
      box.value = text(replica);
      hasBaseline = true;
      box.disabled = false;
    }
  } catch {
    status.dataset.state = "error";
    status.textContent = "could not reach the server";
    return;
  }
  connect();
}

start();