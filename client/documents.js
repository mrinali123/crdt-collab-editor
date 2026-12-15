import { clearAllCopies, countUnsyncedDocuments } from "/client/localstore.js";

const who = document.getElementById("who");
const list = document.getElementById("list");
const message = document.getElementById("message");
const titleInput = document.getElementById("title");

function goToLogin() {
  location.href = "/client/login.html";
}

async function logOut(path) {
  // Offline edits waiting in this browser are deleted by logging out: ask first.
  const waiting = await countUnsyncedDocuments();
  if (waiting > 0 &&
      !confirm(`${waiting} document(s) on this device have changes that never reached the server. Logging out deletes them. Log out anyway?`)) {
    return;
  }
  try {
    await fetch(path, { method: "POST" });
  } finally {
    await clearAllCopies(); // nobody else using this browser may read your documents
    goToLogin();
  }
}
document.getElementById("logout").onclick = () => logOut("/api/logout");
document.getElementById("logoutAll").onclick = () => logOut("/api/logout-all");

function showDocuments(documents) {
  list.replaceChildren(); // empty the list
  if (documents.length === 0) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "Nothing here yet. Name a document above and press Create document.";
    list.append(item);
    return;
  }
  for (const doc of documents) {
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.className = "doc";
    link.href = `/editor?doc=${encodeURIComponent(doc.id)}`;

    // textContent, never innerHTML: titles and names are user input
    const title = document.createElement("span");
    title.className = "doc-title";
    title.textContent = doc.title;

    const leader = document.createElement("span"); // the dotted line between title and details
    leader.className = "leader";
    leader.setAttribute("aria-hidden", "true");

    const tail = document.createElement("span");
    tail.className = "tail";
    const role = document.createElement("span");
    role.className = `role ${doc.role}`;
    role.textContent = doc.role;
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = doc.role === "owner"
      ? new Date(doc.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
      : `from ${doc.ownerName}`;
    tail.append(role, when);

    link.append(title, leader, tail);
    item.append(link);
    list.append(item);
  }
}

async function load() {
  try {
    const me = await fetch("/api/me");
    if (me.status === 401) {
      return goToLogin();
    }
    const data = await me.json();
    who.textContent = `${data.user.name} (${data.user.email})`;

    const response = await fetch("/api/documents");
    if (response.status === 401) {
      return goToLogin();
    }
    showDocuments((await response.json()).documents);
  } catch {
    message.textContent = "Could not reach the server.";
  }
}

document.getElementById("createForm").onsubmit = async (event) => {
  event.preventDefault();
  message.textContent = "";
  try {
    const response = await fetch("/api/documents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: titleInput.value }),
    });
    if (response.status === 401) {
      return goToLogin();
    }
    const data = await response.json();
    if (response.ok) {
      location.href = `/editor?doc=${encodeURIComponent(data.document.id)}`;
    } else {
      message.textContent = data.error || "Something went wrong.";
    }
  } catch {
    message.textContent = "Could not reach the server.";
  }
};

load();