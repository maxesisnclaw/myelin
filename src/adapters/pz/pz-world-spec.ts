/**
 * The Project Zomboid primitive manual, and nothing else: what the raw state contains, what each atomic
 * syscall does, and the engine facts a planner needs to read either of them. No tactics, no priorities,
 * no "always do X" — those belong to the soft layer, where the agent writes them itself.
 */

export const PZ_WORLD_MANUAL = `《PZ 原语手册》

一、raw state（adapter.raw().data）
每次快照都是下面这些段落的原始 JSON，字段没有被裁剪；摘要由软层的 perception 决定，原始数据永远可查。

- state：角色本体。name、x、y、z（格子坐标，x 向东、y 向南、z 是楼层）、bodyHealth（0 就是死了）、
  endurance、fatigue、hunger、thirst、pain、inventoryWeight、maxWeight、shoesCondition、roomName、
  buildingId、buildingRooms[]（当前所在建筑的真实房间名列表，室外为空数组）、isOutside、isAsleep、playerDead、
  equippedWeapon{name, condition, conditionMax}、
  injuries[]（part、bleeding、bleedingTime、deepWounded、deepWoundTime、bandaged、bandageLife、
  bandageDirty、infected、fractured、health）、nearestZombies[]（distance、x、y、knockedDown、
  targetsPlayer、prone）、helicopter{active}。
- inventory：items[]，每件带 id、name、fullType、weight、category。
- control：桥自己的控制状态。frame、armed、intent{kind, stance}、lastRelease{reason}、
  pocket{zombies, standing, live, nearestStanding}。
- sectors：周边分区的密度统计，用来判断哪一片热闹、哪一片空。
- doors：附近的门与窗。objectKey、type（door / window）、open、locked、barricaded、x、y、z。
- containers：附近的容器。containerKey、x、y、z、distance、itemCount、items[]（id、name、fullType、weight）。
- fences：附近的栅栏。objectKey、x、y、z、distance。
- beds：附近 16 格内的床/沙发。beds[] 含 objectKey（可直接传给 sleep）、x、y、z、bedType（goodBed/averageBed/badBed）、inside、buildingDefId、distance。
- fixtures：附近 8 格内的固定设施（水源与灯）。fixtures[] 含 kind（water/light_switch）、name、x、y、z、distance、state。
- ui：当前游戏 UI 平面。paused（游戏是否暂停）、gameSpeed（0=暂停，1=正常倍速）、windows[]（每个可见顶层窗口含 windowId、className、title、text、closable、buttons[{index, internal, text, enabled}]）。
- landmarks：周边值得跑一趟的地标（地图自带的区域合并出来的点）。id、kind、name、value、x、y、
  direction（方位词）、distance（直线格数）。默认给 600 格内最近的 12 个；每种 kind 先各自保留最近一个，
  剩下的名额才按距离补齐，所以远一点的消防局、枪店这类地方不会被同类近点挤掉。
- tick：这一帧的时间戳。

二、原子 syscall（17 个）
每个都是「下一道意图」，返回 { ok, data | error }；bridge 会拒绝它做不到的事，原因写在 error 里。

- nav_goto{ x, y, z? }：走到一个格子。可选 params：run、allowWindow、allowHop、clearance、
  timeoutMs、arrivalRadius、threatGuard、bleedGuard、onThreat（evade / fight_single / stop）。
- nav_head{ dir, dist }：朝一个方位走一段。dir 是 8 向罗盘字母：N / NE / E / SE / S / SW / W / NW（也兼容中文 东/东南/南/西南/西/西北/北/东北）。
- nav_approach{ x, y, z? }：走到一个物体或容器旁边，停在伸手可及的距离。
- nav_room{ roomName | roomDefId, buildingDefId?, z? }：走到一个有名字的房间。
- nav_enter{ buildingDefId | (x, y) }：进一栋建筑。
- combat_stance{ stance, anchor?, params? }：进入一个战斗姿态（例如 clear_pocket、peel_retreat、
  hold_doorway），并保持它。
- door_toggle{ objectKey, op?, preferSide? }：开、关、上锁或解锁一扇门或窗。
- climb_window{ objectKey }：从窗户翻过去，不砸玻璃。
- transfer_item{ itemId, from, to }：把一件东西在背包、袋子、容器、地面之间挪。from / to 是
  inventory、某个 bag、某个 containerKey 或 floor。
- wear_item{ itemId }：穿上身上、鞋或可穿戴的容器。
- equip_weapon{ itemId }：把近战武器或枪拿在手上。
- bandage{ emergency? }：用随身的干净绷带把还没处理的伤口包上。
- interact_menu{ target, maxDepth?, includeUnavailable? }：查询物品（{ kind: "item", itemId }）或地面格（{ kind: "world", x, y, z? }）的原生右键菜单选项，返回带整数 path 与 digest 的树结构。
- interact_invoke{ target, path, expectFn?, digest? }：调用游戏自己的右键菜单里的一项。path 必须是整数下标数组（例如 [0] 或 [1, 2]，先调 interact_menu 获取对应的整数 path 与 digest，绝不可传字符串如 ["Eat"]）；日常吃喝、包扎、撕衣备布优先使用 run_skill("care_self")！
- sleep{ objectKey }：走到床上睡觉。
- ui_action{ action, windowId?, buttonIndex?, internal?, buttonText?, speed? }：通用游戏 UI 操作。
  action="click_button" 点击可见窗口里的按钮（按 buttonIndex / internal / buttonText 定位）；
  action="close" 关闭指定 Lua 窗口；action="set_speed" 设游戏倍速（speed=1 解除暂停恢复正常速度）。
- release_body{ reason? }：立刻松开 cerebellum 对身体的控制。

三、引擎机制事实
- 世界是格子，1 格大约一个身位；跨楼层靠 z，楼梯与门都由导航器自己处理。
- 快照每秒刷新 4 次。syscall 不是「瞬间完成」，而是下达一个带租约（ttlMs）的意图；
  同一个意图重复下达等于续租，不是新的动作。
- control.armed 为 true 时身体由 cerebellum 接管，意图才会真的被执行；false 时只是空转。
- 容器、门、栅栏、僵尸都用距离（格）和 objectKey / containerKey 标识，这些 key 在一段时间内稳定。
- 角色会累、会饿、会渴、会疼；这些数值在 state 里连续变化，没有整数上限或下限。
- 任何 syscall 都可能失败（目标消失、路被堵、手被占住），失败原因在 error 里，读它再决定下一步。

四、世界基础机制（不变事实）
- 移动与噪音：正常步行（run: false）比普通僵尸走得快，且几乎无声；奔跑（run: true）噪音传播半径极大，
  会持续把周边整条街的僵尸吸引过来并消耗大量体力。除贴身险情短冲刺外，平时移动与拉开距离应优先步行。
- 视线与甩怪：僵尸主要靠视觉与听觉追踪。在开阔街面乱跑只会越引越多；绕过建筑转角、穿行灌木树林、
  或进屋关门/拉窗帘才能有效切断僵尸视线与仇恨。
- 战斗常识：落单或 1~2 只僵尸配合趁手近战武器（或推倒踩头）可以安全清理；被多只僵尸贴身包夹极易被咬伤感染致死。
- 生存基础：流血伤口需要干净敷料（绷带或撕碎的布条），脏绷带需更换；赤脚走跑会持续磨伤脚部并感染；
  生肉与腐败食物直接生吃会中毒，需烹饪或选择安全即食食物；随天数推移，城镇会停水停电，并会出现吸引尸潮的直升机事件。

五、长期方向
- 这是一个长期末日生存世界：不只是在出生屋里勉强活过几分钟，而是逐步建立安全的歇脚/补给据点、
  配齐趁手武器、背包、防护衣物与工具，按城镇地标探索高价值地点（消防局、超市、警局、学校、诊所、汽修等），
  并在中长期从容应对停水停电、尸潮与直升机事件。`;

/** The manual, ready to be spliced into a system prompt. */
export function pzManual(): string {
  return PZ_WORLD_MANUAL;
}
