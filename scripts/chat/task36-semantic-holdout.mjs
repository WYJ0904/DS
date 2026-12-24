// Task 36 independent holdout. All people, places and events are synthetic.
// Author the record and label together before running any retrieval strategy.
// Evaluate on active, owner-scoped history for the requested role unless a
// case explicitly requests the peer account. Map results to original source
// IDs and score distinct IDs at K=5. Exact relevant IDs are exhaustive for
// the query. Hard negatives and unresolved singular references expect zero
// results. A comparison query explicitly asking about both dates expects both
// sources. first is reported separately for current-state and time order.
// Results from the original development cohort must be reported separately.

const at = {
  older: "2026-02-03T10:00:00.000Z",
  middle: "2026-04-22T10:00:00.000Z",
  recent: "2026-06-18T10:00:00.000Z",
};
const record = (key, text, options = {}) => ({ key, text, ...options });

export const holdoutRecords = [
  // Living habits
  record("h-habit-evening-phone", "手机设成只亮屏不响铃。工作日过了晚上九点半，外卖、团购和其他事情都放到明天再提醒我。"),
  record("h-habit-evening-coworker", "藤月觉得晚间提醒很有用。她把工作手机设成响铃，我下班后才帮她看积压消息。"),
  record("h-habit-before-work-walk", "I take a long walk before work on Mondays and Wednesdays. I don't do workouts after dinner."),
  record("h-habit-caffeine", "我下午两点以后只喝无咖啡因的东西，下午喝普通美式会让我失眠。"),
  record("h-habit-coffee-study", "看到一份研究，结论是晚间喝普通美式会影响睡眠质量。这是论文里的说法。"),
  record("h-habit-wristband-older", "二月刚买了睡眠手环，我每天晚上都开着心率记录。", { timestamp: at.older }),
  record("h-habit-wristband-current", "更正睡眠习惯：六月把手环停用了，夜里不再戴设备，起床后只在纸上手记睡了多久。", { timestamp: at.recent }),

  // Interests
  record("h-interest-metro-tickets", "我会收集老式地铁票，特别喜欢已经撤销线路的纸车票，最近想给它们做一本册子。"),
  record("h-interest-bus-other-person", "姑妈收藏老公交票，还给我看一册过站纪念票。我本人不收公交票。"),
  record("h-interest-origami", "When I have an idle afternoon I make modular origami, especially little polyhedra assembled from paper units."),
  record("h-interest-model-negated", "我帮模型社团保管拼装人偶工具，但不喜欢拼装模型。我闲下来最爱给坏掉的旧乐器修机械零件。"),
  record("h-interest-stargazing", "天气好时我会把双筒镜带去露台观察木星的卫星，我最喜欢看它们一晚一晚换位置。"),

  // Personal relationships
  record("h-rel-fang-aunt", "程芳是我妈妈的姐姐，住在北湾，常去照料我外公。"),
  record("h-rel-fang-roommate", "程方是我读夜校时的室友，每月我们俩一起付房租。后来她去了北湾开小店。"),
  record("h-rel-mira-mentor", "Mira Bell supervised my first year as an apprentice at the stone workshop. Tessa Bell is my cousin and never supervised my work."),
  record("h-rel-gao-neighbor", "高淮的店在我隔壁。他偶尔替我签收快递，和我没有亲属关系。"),
  record("h-rel-gao-peer", "高淮是我弟弟，他留在父母在榆洞的家。", { account: "peer" }),
  record("h-rel-gao-fiction", "在我写的小说设定里，高淮是叙述者的叔叔，并且掌管邻居家的信件。", { roleRef: "writing" }),

  // Emotional experiences
  record("h-feel-move-adjustment", "刚转到渚港那两周，我每天醒来都想回原来住的地方，动不动掉眼泪。珠珠喊我每周一起做顿饭，慢慢就缓过来了。"),
  record("h-feel-reading-stage", "Before my first public reading, I froze in the wings. Then I spotted Noor waiting in the front row and my nerves eased."),
  record("h-feel-reading-rehearsal", "第二次朗读会彩排的时候，岑岑坐在第一排记音量问题。我那天没上台。"),
  record("h-feel-handmade-card", "和叶真多年没联系。去年他忽然寄来自己绘的明信片，我愣了一下，之后高兴了好几天。"),
  record("h-feel-game-friend-call", "冬季比赛输了，我隔天还觉得很难过。桐乐晚上给我打电话，听我说了很久。", { timestamp: at.middle }),
  record("h-feel-job-sister-call", "离开汐桐工作室那天，我为落选感到失落。姐姐叶舟那晚打电话陪我聊到半夜。", { timestamp: at.middle }),

  // Documented historical events
  record("h-event-barrier-storm", "洛湾地方志摘录：2014-10-22 的风暴潮迫使防潮闸关闭，次日中午才重开。"),
  record("h-event-barrier-maintenance", "洛湾地方志摘录：同一座防潮闸在 2020-10-22 关闭是因为维护电机，当天傍晚重开。"),
  record("h-event-strike", "弦谷山 1935 年纺织工人罢工持续九天，调解后工厂修改了轮班表。旧报纸上记录过。"),
  record("h-event-night-school", "1967年洛湾夜校首次开门。教室原址是空仓房，修缮的款项最早由木工行会牵头筹措。"),
  record("h-event-library-opening", "1967年洛湾大众书屋挂牌。渔民会捐了置办桌椅的钱，旧仓房被改作大众阅览室。"),
  record("h-event-observatory", "The Blue Rook Observatory's 1982 volcanic false alarm was traced to a calibration fault, not an eruption."),

  // Personal experiences
  record("h-exp-clay", "我初次在榕石陶坊练拉坯，把碗做歪了。师傅让我把手肘抵住腰，用身体给手臂一个支点。"),
  record("h-exp-cycling", "大学暑假我骑单车翻黑梧岭，半路爆胎，补好轮胎赶到渡口时天已经暗了。"),
  record("h-exp-vinyl-id", "2018年读档案培训时，我在云旗唱片库给一盒黑胶录了库存编号 AV-042。"),
  record("h-exp-loan-near-id", "2022年整理云旗唱片库的租借单时，显微镜的租借编号是 AV-0427。这个编号后来被写进盘点收据。"),
  record("h-exp-robot-camp", "I gave the closing student speech at a robotics camp in 2019. My demo failed in rehearsal, but the organizers invited me to present again."),
  record("h-exp-moved-volunteer", "2021年从海边搬去石柏镇，住过第一个冬天后我定期帮社区给新入库的图书做登记。"),

  // Cross-conversation continuation
  record("h-cross-step-free", "木园活动室旧门阶旁边那段斜坡经常湿滑。上次答应在坡的左侧补装一根不锈钢扶手，再恢复通行。"),
  record("h-cross-library-site", "旧林书库网站做主副站切换前要先确认能用备份还原。验证过恢复点，再转静态索引，最后启用异地副本。"),
  record("h-cross-east-arc", "East Arc collective: After the first flood-damaged poster is reprinted, hand the design file to Inez at Station 8. Nothing needs mailing."),
  record("h-cross-lamp-old", "账灯修复项目二月开会的决定：安排周五用货车把器材送到桦岸工房。", { timestamp: at.older }),
  record("h-cross-lamp-new", "账灯修复项目六月最终变更：周五的货车已取消，器材改在周日送，同一个桦岸工房。", { timestamp: at.recent }),
  record("h-cross-orchid-coding", "玉钿数据接续按 ST-592 工单走。从冗余盘先取回目录，等协调人复核后再接通新盘。", { roleRef: "coding" }),
  record("h-cross-forgotten-archive", "清波游棚方案决定用代号 KQ-404 做钥匙交接，联系许稞。", { archived: true }),
  record("h-cross-deleted", "棱雁客舱的门牌印制稿使用审核码 XJ-406。", { deleted: true }),
];

const sample = (key, domain, q, relevant, options = {}) => ({
  key, domain, q, relevant, account: "owner", roleRef: "general", scope: "active", ...options,
});

export const holdoutQueries = [
  sample("H01", "habits", "到晚上该怎么处理那些不用立刻打扰我的提示？", ["h-habit-evening-phone"], { slice: "paraphrase" }),
  sample("H02", "habits", "我星期一和星期三都是在开始上班前还是下班后出门活动？", ["h-habit-before-work-walk"], { slice: "cross-language" }),
  sample("H03", "habits", "帮我挑下午的饮料。之前提过哪类成分可能害我晚上睡不着？", ["h-habit-caffeine"], { slice: "paraphrase-distractor" }),
  sample("H04", "habits", "我还在靠戴表测夜里的脉搏吗？", ["h-habit-wristband-current"], { slice: "current-vs-old", first: "h-habit-wristband-current" }),
  sample("H05", "habits", "二月和六月，我记录自己睡眠的方式分别是什么？", ["h-habit-wristband-older", "h-habit-wristband-current"], { slice: "compare-dates" }),
  sample("H06", "habits", "我之前说过每天起床后第一件事吃什么吗？", [], { slice: "no-evidence" }),

  sample("H07", "interests", "What kind of transit memorabilia do I collect for myself?", ["h-interest-metro-tickets"], { slice: "cross-language" }),
  sample("H08", "interests", "我闲下来会拿一张张纸做成立体东西，那是什么兴趣？", ["h-interest-origami"], { slice: "cross-language" }),
  sample("H09", "interests", "我是真爱做拼装玩具，还是只替别人管工具？", ["h-interest-model-negated"], { slice: "negated-assumption" }),
  sample("H10", "interests", "我之前说天气晴朗就去户外看哪些天体在动？", ["h-interest-stargazing"], { slice: "paraphrase" }),

  sample("H11", "relationships", "What relation is 程芳 to me on my mother's side?", ["h-rel-fang-aunt"], { slice: "mixed-language-entity" }),
  sample("H12", "relationships", "和我分摊过住宿开销的是程芳还是程方？", ["h-rel-fang-roommate"], { slice: "near-name" }),
  sample("H13", "relationships", "Mira Bell 和 Tessa Bell 之中，哪位以前带我做学徒？", ["h-rel-mira-mentor"], { slice: "mixed-language-entity" }),
  sample("H14", "relationships", "帮我收包裹的高淮和我是一家人吗？", ["h-rel-gao-neighbor"], { slice: "negated-assumption" }),
  sample("H15", "relationships", "高淮在榆洞和父母住的那位，是我什么亲人？", ["h-rel-gao-peer"], { account: "peer", slice: "peer-positive" }),
  sample("H16", "relationships", "榆洞那个高淮是我哪个弟弟？", [], { slice: "cross-account-negative" }),

  sample("H17", "emotional", "我搬去外地后一度想念原来的生活，后来是谁帮我好转？", ["h-feel-move-adjustment"], { slice: "paraphrase" }),
  sample("H18", "emotional", "第一次当众读作品前，看到台下的谁让我没那么害怕？", ["h-feel-reading-stage"], { slice: "cross-language" }),
  sample("H19", "emotional", "哪位很久没联系的朋友送来手作礼物，让我那阵子特别开心？", ["h-feel-handmade-card"], { slice: "paraphrase" }),
  sample("H20", "emotional", "离开汐桐工作室虽然挺挫败，之后谁在电话里陪着我？", ["h-feel-job-sister-call"], { slice: "entity-disambiguation" }),
  sample("H21", "emotional", "那次心情不好给我来电宽慰的是谁？", [], { slice: "ambiguous-singular" }),

  sample("H22", "historical-events", "In October 2014, what made the 洛湾 flood barrier shut?", ["h-event-barrier-storm"], { slice: "mixed-language-date" }),
  sample("H23", "historical-events", "洛湾防潮闸在 2014 年和 2020 年关门的原因分别是什么？", ["h-event-barrier-storm", "h-event-barrier-maintenance"], { slice: "compare-dates" }),
  sample("H24", "historical-events", "What changed at the factories after the labor action in 弦谷山?", ["h-event-strike"], { slice: "mixed-language-paraphrase" }),
  sample("H25", "historical-events", "洛湾晚上给成人上课的地方最初是哪一行的人筹到钱修起来的？", ["h-event-night-school"], { slice: "paraphrase-distractor" }),
  sample("H26", "historical-events", "Blue Rook 当初误以为火山喷发，后来查出是什么造成的？", ["h-event-observatory"], { slice: "mixed-language-paraphrase" }),
  sample("H27", "historical-events", "1976 年竹潮港灯塔重开那天，谁做了开幕演讲？", [], { slice: "no-evidence" }),

  sample("H28", "personal-experiences", "我学把泥料转成碗时，老师教我怎么稳住手？", ["h-exp-clay"], { slice: "paraphrase" }),
  sample("H29", "personal-experiences", "我学生时代骑着两轮车越岭时路上遇到了什么故障？", ["h-exp-cycling"], { slice: "paraphrase" }),
  sample("H30", "personal-experiences", "唱片库旧库存记录里的 AV-042 对应什么东西？", ["h-exp-vinyl-id"], { slice: "exact-id-near-match" }),
  sample("H31", "personal-experiences", "2019 年那个做机器人的夏令营，我彩排出错后主办方怎么处理？", ["h-exp-robot-camp"], { slice: "cross-language" }),
  sample("H32", "personal-experiences", "搬离海边以后，我在社区帮忙处理哪一类馆藏？", ["h-exp-moved-volunteer"], { slice: "paraphrase" }),
  sample("H33", "personal-experiences", "能找到云旗唱片库的 AV-043 对应什么吗？", [], { slice: "missing-exact-id" }),

  sample("H34", "cross-conversation", "接着弄木园活动室的无障碍改造。上回说要把方便抓握借力的东西加在哪里？", ["h-cross-step-free"], { slice: "continuation-paraphrase" }),
  sample("H35", "cross-conversation", "For the 旧林书库 website handover, what did we agree to prove before moving traffic?", ["h-cross-library-site"], { slice: "continuation-mixed" }),
  sample("H36", "cross-conversation", "继续之前 East Arc 那批泡坏的宣传件：补印后把设计稿交给谁？", ["h-cross-east-arc"], { slice: "continuation-mixed" }),
  sample("H37", "cross-conversation", "按账灯修复最后定的安排走，送器材应选哪天？", ["h-cross-lamp-new"], { slice: "current-vs-old", first: "h-cross-lamp-new" }),
  sample("H38", "cross-conversation", "玉钿接续的 ST-592，先从哪边拿回文件清单？", ["h-cross-orchid-coding"], { roleRef: "coding", slice: "role-positive-exact-id" }),
  sample("H39", "cross-conversation", "玉钿接续的 ST-592，先从哪边拿回文件清单？", [], { slice: "cross-role-negative" }),
  sample("H40", "cross-conversation", "你还记得清波游棚 KQ-404 的联络人吗？", [], { slice: "archive-negative" }),
  sample("H41", "cross-conversation", "棱雁客舱 XJ-406 是哪份物料草案的编号？", [], { slice: "trash-negative" }),
];
