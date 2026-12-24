const button = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" });
const modelDialog = page => page.getByRole("dialog", { name: "选择模型" });
const modelOpener = page => button(page, /^模型，/u);

export async function openPreviewRoleManager(page) {
  await page.locator(".model-picker-trigger:enabled").waitFor();
  const trigger = button(page, /^角色，/u);
  const manage = button(page, "角色管理");
  if (await trigger.isVisible()) await trigger.click();
  else if (!await manage.isVisible()) await button(page, "打开侧边栏").click();
  await manage.click();
  const dialog = page.getByRole("dialog", { name: "角色管理" });
  await dialog.waitFor();
  return page.locator("dialog.role-dialog[open]");
}

export async function chooseDialogModel(dialog, name) {
  await dialog.waitFor();
  const expand = button(dialog, "查看全部模型");
  if (await expand.isVisible()) await expand.click();
  const search = dialog.getByRole("searchbox");
  if (await search.isVisible()) await search.fill(name);
  await button(dialog, new RegExp(name, "u")).click();
  await dialog.waitFor({ state: "hidden" });
}

export async function previewPickModel(page, name) {
  await modelOpener(page).click();
  await chooseDialogModel(modelDialog(page), name);
}

export async function previewThinking(page, value) {
  const select = page.getByRole("combobox", { name: "思考", exact: true });
  const inDialog = !await select.isVisible();
  if (inDialog) {
    await modelOpener(page).click();
    const dialog = modelDialog(page);
    await dialog.waitFor();
    const choice = dialog.locator(`[data-thinking-choice="${value}"]`);
    if (await choice.isVisible()) {
      await choice.click();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      return;
    }
    const settings = button(dialog, "思考设置");
    if (await settings.isVisible() && !await select.isVisible()) await settings.click();
    if (value === "default" && !await select.isVisible() && await dialog.locator(".thinking-picker").isVisible()) {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      return;
    }
  }
  await select.selectOption(value);
  if (inDialog) {
    await page.keyboard.press("Escape");
    await modelDialog(page).waitFor({ state: "hidden" });
  }
}

export async function previewWeb(page, mode) {
  const legacyMode = page.getByRole("combobox", { name: "联网工具", exact: true });
  if (await legacyMode.isVisible()) {
    await legacyMode.selectOption(mode);
    return;
  }
  const smart = button(page, "智能搜索");
  const gemini = button(page, "读取链接");
  const deepSeek = await smart.isVisible();
  const control = deepSeek ? smart : gemini;
  const wanted = mode === "search" || mode === "search_and_read" || (!deepSeek && mode === "read");
  if ((await control.getAttribute("aria-pressed")) !== String(wanted)) await control.click();
}
