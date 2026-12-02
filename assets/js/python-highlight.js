// Chroma marks most Python calls as ordinary names.
document.querySelectorAll(".hextra-code-block code.language-python .n").forEach((name) => {
  const next = name.nextElementSibling;
  if (next?.classList.contains("p") && next.textContent.startsWith("(")) {
    name.classList.add("code-call");
  }
});
