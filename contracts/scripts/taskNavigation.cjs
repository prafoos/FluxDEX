const taskLabels = { swap: "Swap", liquidity: "Liquidity", faucet: "Faucet" };

async function activateTaskPanel(page, task, { timeout = 10_000 } = {}) {
  const label = taskLabels[task];
  if (!label) throw new Error(`Unknown exchange task: ${task}`);
  const navigation = page.getByRole("navigation", { name: "Exchange tasks", exact: true });
  const button = navigation.getByRole("button", { name: label, exact: true })
    .and(navigation.locator(`button[aria-controls="${task}"]`));
  const panel = page.locator(`#${task}`);
  let stage = "visible navigation control";
  try {
    await button.waitFor({ state: "visible", timeout });
    if (await button.getAttribute("aria-pressed", { timeout }) !== "true") {
      await button.click({ timeout });
    }
    stage = "selected navigation and settled panel";
    await page.waitForFunction((id) => {
      const nav = document.querySelector('nav[aria-label="Exchange tasks"]');
      const target = document.getElementById(id);
      const viewport = target?.closest(".task-viewport");
      return nav?.querySelector(`button[aria-controls="${id}"][aria-pressed="true"]`) &&
        viewport && !viewport.hasAttribute("data-motion") &&
        target.matches('[data-shown="true"][aria-hidden="false"]:not([inert])') &&
        [...viewport.querySelectorAll(".task-slot")].every((slot) =>
          slot === target || slot.matches('[data-shown="false"][aria-hidden="true"][inert]')) &&
        [...nav.querySelectorAll("button[aria-controls]")].every((control) =>
          control.getAttribute("aria-pressed") === String(control.getAttribute("aria-controls") === id));
    }, task, { timeout });
    await panel.waitFor({ state: "visible", timeout });
    if (task === "swap") {
      stage = "actionable Swap amount and token selectors";
      const input = panel.getByRole("textbox", { name: "Input amount", exact: true });
      await input.click({ trial: true, timeout });
      if (!await input.isEditable({ timeout })) throw new Error("Swap amount is read-only.");
      const selectors = panel.locator("button.token-select");
      for (const side of [0, 1]) await selectors.nth(side).click({ trial: true, timeout });
    }
    return panel;
  } catch (cause) {
    const diagnostics = await page.locator(".main-tabs, .task-viewport").evaluateAll((nodes) =>
      nodes.map((node) => ({
        element: node.className, motion: node.getAttribute("data-motion"),
        controls: [...node.querySelectorAll("button[aria-controls], .task-slot")].map((element) => ({
          id: element.id, controls: element.getAttribute("aria-controls"),
          pressed: element.getAttribute("aria-pressed"), hidden: element.getAttribute("aria-hidden"),
          shown: element.getAttribute("data-shown"), inert: element.inert,
          visibility: getComputedStyle(element).visibility,
        })),
      }))).catch(() => []);
    throw new Error(`Cannot activate ${label}: ${stage}. ${JSON.stringify(diagnostics)}`, { cause });
  }
}

module.exports = { activateTaskPanel };
