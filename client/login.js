const form = document.getElementById("form");
const nameRow = document.getElementById("nameRow");
const nameInput = document.getElementById("name");
const emailInput = document.getElementById("email");
const passwordInput = document.getElementById("password");
const submitButton = document.getElementById("submit");
const toggleButton = document.getElementById("toggle");
const message = document.getElementById("message");
const showPasswordButton = document.getElementById("showPassword");

const googleBlock = document.getElementById("googleBlock");

let mode = "login"; // or "register"

// Why did a Google sign-in send us back here? The address carries a short code only;
// we show our own sentence for it (never text taken from the address).
const GOOGLE_ERRORS = {
  google_failed: "Google sign-in did not work. Please try again.",
  google_cancelled: "Google sign-in was cancelled.",
  google_unverified: "Google says that email address is not verified, so we cannot use it.",
  google_conflict: "That email already belongs to a different Google account.",
};
const errorCode = new URLSearchParams(location.search).get("error");
if (errorCode && Object.hasOwn(GOOGLE_ERRORS, errorCode)) {
  message.textContent = GOOGLE_ERRORS[errorCode];
}

// Show the Google button only when the server has Google sign-in set up.
fetch("/api/auth/providers")
  .then((response) => (response.ok ? response.json() : { google: false }))
  .then((providers) => {
    googleBlock.hidden = !providers.google;
  })
  .catch(() => {});

toggleButton.onclick = () => {
  mode = mode === "login" ? "register" : "login";
  nameRow.hidden = mode === "login";
  submitButton.textContent = mode === "login" ? "Log in" : "Create account";
  toggleButton.textContent =
    mode === "login" ? "Create an account instead" : "I already have an account";
  passwordInput.autocomplete = mode === "login" ? "current-password" : "new-password";
  message.textContent = "";
};

showPasswordButton.onclick = () => {
  const reveal = passwordInput.type === "password";
  passwordInput.type = reveal ? "text" : "password";
  showPasswordButton.textContent = reveal ? "Hide" : "Show";
  showPasswordButton.setAttribute("aria-pressed", String(reveal));
  passwordInput.focus();
};

form.onsubmit = async (event) => {
  event.preventDefault();
  message.textContent = "";
  submitButton.disabled = true;

  try {
    const response = await fetch(`/api/${mode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: nameInput.value,
        email: emailInput.value,
        password: passwordInput.value,
      }),
    });
    const data = await response.json();

    if (response.ok) {
      location.href = "/";
    } else {
      message.textContent = data.error || "Something went wrong.";
    }
  } catch {
    message.textContent = "Could not reach the server.";
  } finally {
    submitButton.disabled = false;
  }
};