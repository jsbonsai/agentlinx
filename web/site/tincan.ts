// The homepage's only script: the Copy buttons. Everything else on the page is static HTML.
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
  button.addEventListener("click", async () => {
    const text = button.dataset.copy ?? "";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard access can be refused (no HTTPS, a browser setting): select the command instead.
      const label = button.previousElementSibling;
      if (label) {
        const range = document.createRange();
        range.selectNodeContents(label);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      return;
    }
    button.textContent = "Copied";
    button.setAttribute("data-copied", "");
    setTimeout(() => {
      button.textContent = "Copy";
      button.removeAttribute("data-copied");
    }, 1600);
  });
}
