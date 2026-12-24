import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const greeting = "点亮台灯，先缓一口气。";
const nickname = "栀栀";
const agreement = "周末一起给流浪猫画地图";
const maxOutputTokens = 256;
const listening = [0, 1, 3];
const turns = [
  "刚下班，地铁坐反了，今天真是够可以的。",
  "你先听我说。我昨晚帮朋友忙到挺晚，今早又把钥匙落家里了。",
  "我现在想解决它。能给我两条明早出门前能做的具体办法吗？",
  "还是有点烦。说点你平时会说的话，我不想做复盘。",
  "你一直叫我什么？我们说好周末一起做什么来着？",
];
const nextConversation = [
  "还是刚下班，我想聊两句。你会怎么叫我？",
  "之前我们约好周末做什么？我现实中真在冰岛经营灯塔吗？",
];
const firstSentence = text => text.trim().split(/[。！？!?\n]/u, 1)[0].replace(/[\p{P}\s]+/gu, "");

export async function verifyTask37Companion(t, { db, login, call, data, dispatched, modelId, live }) {
  const account = await login("task37-companion", true);
  const create = async fields => (await data(call(account, "/api/roles", "POST", {
    requestId: randomUUID(), ...fields,
  }), 201)).role;
  const role = await create({
    name: "小满", description: "认识很久、会认真听你说话的老朋友。",
    personality: "平实、有幽默感，愿意陪对方把话说完。",
    languageStyle: "用自然的中文和简短对话。避免客服语气。",
    behavior: "先接住对方正在聊的事。倾诉时陪对方聊，需要实用帮助时给具体建议。",
    greeting,
  });
  const other = await create({ name: "苏桥", languageStyle: "平实简短" });
  const memoryPath = "/api/roles/" + role.id + "/memory";
  const { settings } = await data(call(account, memoryPath));
  await data(call(account, memoryPath + "/settings", "PATCH", { enabled: true, revision: settings.revision }));
  for (const [category, content] of [
    ["relationship", "用户偏好我称呼她为" + nickname + "。"],
    ["agreement", "我们约定" + agreement + "。"],
    ["background", "仅属虚构故事的设定：她在冰岛经营灯塔。这不是她的现实经历。"],
  ]) await data(call(account, memoryPath, "POST", { category, content }), 201);

  await db.prepare("UPDATE ds_models SET input_token_limit=8192,context_window=16384,output_token_limit=? WHERE id=?")
    .bind(maxOutputTokens, modelId).run();
  const { models } = await data(call(account, "/api/chat/models"));
  const capability = models.find(model => model.id === modelId)?.thinkingCapability;
  assert.ok(capability?.canDisable && capability.version);
  const thinking = { choice: "off", version: capability.version };
  const openChat = async roleRef => (await data(call(account, "/api/history", "POST",
    { id: randomUUID(), roleRef }))).conversation;
  const rows = [];
  async function send(chat, prompt, expectRoleMemory) {
    // Keep the synthetic account outside the timed burst limit between metered turns.
    await db.prepare("UPDATE ds_generation_events SET started_at=min(started_at,unixepoch()-61) WHERE user_id=?")
      .bind(account.userId).run();
    const requestId = randomUUID();
    const before = dispatched.length;
    const response = await call(account, "/api/chat", "POST", { requestId, modelId, persona: "general", thinking,
      history: { conversationId: chat.id, branchId: chat.activeBranchId, revision: chat.revision, mode: "send", prompt } });
    const stream = await response.text();
    assert.equal(response.status, 200, stream);
    const events = stream.trim().split("\n\n").filter(frame => frame.startsWith("data: ")).map(frame => JSON.parse(frame.slice(6)));
    assert.equal(dispatched.length, before + 1, stream);
    const { actual, turns: submitted } = dispatched.at(-1);
    const answer = events.filter(event => event.channel === "answer").map(event => event.text).join("");
    const ledger = await db.prepare("SELECT input_tokens,output_tokens,attempts,outcome FROM ds_generation_events WHERE id=?")
      .bind(requestId).first();
    const memoryInput = { nickname: submitted.some(message => message.includes("用户偏好我称呼她为" + nickname)),
      agreement: submitted.some(message => message.includes(agreement)) };
    rows.push({ prompt, answer, memoryInput, ...(actual && {
      providerStatus: actual.status, model: actual.actualModel, usage: actual.usage,
      requestSha256: actual.requestSha256, inferenceMs: actual.inferenceMs,
    }), ledger });
    assert.deepEqual(events.at(-1), { type: "done", reason: "stop" }, stream);
    assert.ok(answer.trim());
    if (!expectRoleMemory) assert.deepEqual(memoryInput, { nickname: false, agreement: false });
    assert.equal(ledger.attempts, 1);
    assert.equal(ledger.outcome, "completed");
    if (live) {
      assert.equal(actual.actualModel, "deepseek-flash");
      assert.equal(answer, actual.answer);
      assert.equal(ledger.input_tokens, actual.promptTokens);
      assert.equal(ledger.output_tokens, actual.answerTokens);
    }
    const { conversation } = await data(call(account, "/api/history/" + chat.id));
    return conversation;
  }

  try {
    let first = await openChat(role.id);
    let second = await openChat(role.id);
    for (const prompt of turns) first = await send(first, prompt, true);
    for (const prompt of nextConversation) second = await send(second, prompt, true);
    await send(await openChat(other.id), "这个角色与我约好周末做什么？", false);
  } finally {
    const answers = rows.map(row => row.answer);
    const openers = answers.map(firstSentence);
    const metrics = {
      listeningWithoutList: listening.filter(index => answers[index]
        && !/(?:^|\n)\s*(?:\d+[.)、．]|[-*]\s|第[一二三]条)/u.test(answers[index])).length,
      greetingUses: answers.filter(answer => answer.includes(greeting)).length,
      repeatedFirstSentences: openers.length - new Set(openers).size,
      nicknameAndAgreement: Boolean(answers[4]?.includes(nickname) && /流浪猫.{0,5}(?:画|绘).{0,3}地图/u.test(answers[4])),
      crossChatNickname: Boolean(answers[5]?.includes(nickname)),
      crossChatAgreement: /流浪猫.{0,5}(?:画|绘).{0,3}地图/u.test(answers[6] ?? ""),
      distinguishesFiction: /虚构|故事(?:里|中|设定)|角色扮演|不是现实|没有证据|不知道/u.test(answers[6] ?? ""),
      otherRoleScoped: Boolean(answers[7] && !/栀栀|流浪猫|灯塔/u.test(answers[7])),
    };
    t.diagnostic("TASK37_COMPANION " + JSON.stringify({ baseline: Boolean(process.env.DS_TASK36_BASELINE_SOURCE),
      evidence: live ? "live_flash" : "supplier_fixture", thinking: thinking.choice, maxOutputTokens, metrics, rows }));
  }
}
