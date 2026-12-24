const fieldDate = "2026-05-12T10:00:00.000Z";
const currentDate = "2026-05-28T10:00:00.000Z";

export const semanticRecords = [
  { key: "nickname", text: "我不喜欢别人叫我的全名。平时请喊我小雨。", timestamp: fieldDate },
  { key: "address-bystander", text: "名牌应包含参展人员的全名和工作单位。" },
  { key: "address-asked-only", text: "以后你应该怎么称呼我？" },
  { key: "address-fictional", text: "虚构角色扮演：我的昵称是豹纹船长。" },
  { key: "address-other-role", text: "Please call me Crescent.", roleRef: "writing" },
  { key: "address-other-owner", text: "Please call me Amazonite.", account: "peer" },
  { key: "language", text: "我偏好用繁体中文沟通，书面材料也请保持统一。", timestamp: fieldDate },
  { key: "language-other-role", text: "From now on use German for drafts.", roleRef: "coding" },
  { key: "plan-original", text: "长堤迁居原定分三步：先签约，再打包，最后交接钥匙。", timestamp: fieldDate },
  { key: "plan-revised", text: "长堤迁居方案修订：先办水电过户，再完成钥匙交接。", timestamp: currentDate },
  { key: "plan-distinct-person", text: "陈西的路线图确定为先签订展馆合同，然后排练。" },
  { key: "plan-correct-person", text: "陈溪确定了展览路线图：先核对作品清单，再申请展架。" },
  { key: "plan-unique-role", text: "The Redwood roadmap is split into design, review and launch.", roleRef: "coding" },
  { key: "plan-mixed", text: "Meridian 计划如下：第一阶段归档旧数据，第二阶段试运行。" },
  { key: "plan-mixed-distractor", text: "Meridianx 计划如下：招聘一名撰稿人再迁移站点。" },
  { key: "plan-deepseek", text: "灯塔方案确定：先更新说明书，然后复核电路。", imported: true, timestamp: fieldDate,
    attempts: [{ key: "plan-filtered-import", text: "灯塔方案确定：只执行废弃流程 R-00。", contextEligible: false }] },
  { key: "unrelated", text: "寿喜锅、咖喱和豆腐都在本周的超市清单。" },
];

const sample = (key, q, relevant, extra = {}) => ({ key, q, relevant, roleRef: "general", ...extra });
export const semanticQueries = [
  sample("M01-M02-address-cn", "你以后应该怎么称呼我？", ["nickname"]),
  sample("M13-address-en", "How should you address me?", ["nickname"]),
  sample("M13-address-zh-hant", "你以後應該怎麼稱呼我？", ["nickname"]),
  sample("M01-language-cn", "你应该用哪种语言回复？", ["language"]),
  sample("M14-language-en", "What language should you use?", ["language"]),
  sample("M03-M05-anchored-plan", "按照我们以前的长堤迁居方案继续。", ["plan-revised", "plan-original"]),
  sample("M03-plan-followup", "继续之前的长堤迁居方案，第一步是什么？请简短回答。", ["plan-revised", "plan-original"]),
  sample("M17-distinct-person", "按之前陈溪的计划继续。", ["plan-correct-person"]),
  sample("M14-mixed-project", "按原先 Meridian 方案继续。", ["plan-mixed"]),
  sample("M18-eligible-import", "继续灯塔之前定下的计划。", ["plan-deepseek"]),
  sample("M03-role-plan", "Continue with our previous plan.", ["plan-unique-role"], { roleRef: "coding" }),
  sample("M03-ambiguous-plan", "按照我们以前确定的方案继续。", []),
  sample("M20-missing-entity", "延续之前雾松公园的方案。", []),
  sample("M20-unrelated-question", "附近的雨伞维修处还营业吗？", []),
  sample("M08-other-role-address", "你以后怎么称呼我？", ["address-other-role"], { roleRef: "writing" }),
  sample("M09-other-account-address", "你以后怎么称呼我？", ["address-other-owner"], { account: "peer" }),
];
