// The moving example on the login page: two people write in the same document at the same
// moment, each in their own pen colour. It is only decoration (the page marks it aria-hidden).

const demo = document.getElementById("demo");

if (demo) {
  const writers = [
    { name: "Ada", pen: "var(--pen-1)", text: "Draft the intro before Friday.", startAfter: 500 },
    { name: "Bob", pen: "var(--pen-2)", text: "Add the benchmark table.", startAfter: 1300 },
  ];
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  for (const writer of writers) {
    const line = document.createElement("div");
    line.className = "demo-line";
    line.style.setProperty("--pen", writer.pen);

    const letters = document.createElement("span");
    const caret = document.createElement("span");
    caret.className = "demo-caret";
    caret.dataset.name = writer.name;
    line.append(letters, caret);
    demo.append(line);

    if (reduceMotion) {
      letters.textContent = writer.text;
      continue;
    }

    let typed = 0;
    const typeNext = () => {
      typed++;
      letters.textContent = writer.text.slice(0, typed);
      if (typed < writer.text.length) {
        setTimeout(typeNext, 60 + Math.random() * 80); // uneven, like a real person
      }
    };
    setTimeout(typeNext, writer.startAfter);
  }
}