// Pure helpers for Chinese narrative summaries. No network, storage or host dependencies.
const clockValue = /^(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*)?(?:\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|[零〇一二三四五六七八九十百千万两\d]+(?:点|时)(?:[零〇一二三四五六七八九十两\d]+分?)?)$/u;
const counter = /^(?:第\s*)?[零〇一二三四五六七八九十百千万两\d]+(?:\s*(?:分钟|回合|轮))?$/u;
const dateValue = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?$/u;
const liveLabel = /^(?:(?:当前|目前|此时|现在)(?:的)?(?:世界(?:的)?)?|世界(?:的)?)(?:轮次|回合数?|分钟数?|时间|时刻|日期|游戏时间|时钟)(?:逐字)?(?:确认|更新|调整|记录|显示|变)?\s*[为是到至：:=]?\s*/u;

function isSnapshot(clause) {
    const label = clause.match(liveLabel);
    if (label) {
        const value = clause.slice(label[0].length);
        return clockValue.test(value) || counter.test(value) || dateValue.test(value);
    }
    const prefix = clause.match(/^(?:现在|目前|此时|当前)\s*(?:是|为|已到|已至)\s*/u);
    return !!prefix && clockValue.test(clause.slice(prefix[0].length));
}

/** Remove standalone status fields without deleting times inside events or deadlines. */
export function stripStatusSnapshots(text) {
    return text.split('\n').map(line => {
        const pieces = line.split(/([，,。；;！!？?])/u);
        let output = '';
        let changed = false;
        for (let i = 0; i < pieces.length; i += 2) {
            const mark = pieces[i + 1] ?? '';
            if (!isSnapshot(pieces[i].trim())) {
                output += pieces[i] + mark;
                continue;
            }
            changed = true;
            if (/[。！!？?]/u.test(mark)) output = output.replace(/[，,；;]\s*$/u, mark);
        }
        return changed ? output.replace(/[，,；;]\s*$/u, '').trim() : line;
    }).join('\n').trim();
}

// Use the requested operation as well as the subject. A noun shared by
// two unrelated events is insufficient, e.g. shipping and inspecting a parcel.
const investigate = /调查|查明|查清|追查|查出|查到|破案/u;
const actions = [
    /支付|付清|付了|付款|缴纳|缴清|结清|交费|扣款|买单/u,
    /寄出|寄送|寄走|邮寄|发货|寄了|寄给|发出包裹/u,
    /签收|收下|收到|接收|收到了/u,
    /准备|备好|备齐|整理|备妥/u,
    /打开|拆开|检查|查验|验货/u,
    /核对|核查|审核|复核/u,
    investigate,
    /确认|确定|核实/u,
    /登记|办理|报名|报到|注册/u,
    /归还|还给|交还|退还/u,
    /交接|移交|送交|交给|递交|送到/u,
    /领取|取回|提取|拿到|取货/u,
    /购买|买车|买下|购入/u,
    /联系|致电|打电话|通话/u,
    /预约|预订|订好/u,
];
const operationWords = new RegExp(actions.map(pattern => pattern.source).join('|'), 'gu');
const cancel = /取消|放弃|撤销|作废|撤回|终止|中止|不再追查|不再继续|决定不去|不用再/u;
const failure = /失败|未能完成|告吹|没能完成|未通过|无法完成|未获批准|被拒绝|未成功/u;
const success = /已经|已(?:经)?|完成|成功|办妥|完毕|查明|查清|查出|结清|付清|缴清|签收|备齐|备好|备妥|解决|送达|寄出|交给|了(?:$|[”」])/u;
const deferred = /没(?:有)?|尚未|暂未|还未|并未|未曾|还没|未完|未确认|未寄|未付|未查|未办|未到|未收|不想|不会|不打算|不能|不要|不用取消|不必|别|拒绝取消|拒绝放弃|取消不了|无法取消|并不|暂缓|搁置|尚待|未决|待定|不取消|不放弃/u;
const uncertain = /是否|能否|要不要|考虑|想要|打算|准备去|计划于|计划要|如果|假如|请(?:你|帮|尽快|寄|付|于|在)|打算|明天(?:再|会)?|后天|将要|即将|预计|可能|有待|请问|还要|希望|拟于|待办|吗[”」]?$|[？?]/u;
const noProgress = /未(?:再|曾)?(?:涉及|提及|提到|讨论|处理|触及|推进)|没有(?:再)?(?:涉及|提及|提到|进展|回应|后续)|未有进展|与本轮无关|话题转移|转移话题|暂时搁置|不再提及/u;

function tokens(text, player) {
    let value = text.toLowerCase();
    if (player?.trim()) value = value.split(player.trim().toLowerCase()).join(' ');
    value = value.replace(operationWords, ' ')
        .replace(/\buser\b|主角|玩家|来客|本轮|上次|之前|后来|已经|完成|取消|放弃|决定|停止|失败|仍然|继续|需要|要求|根据|计划|约定|当前|时间|时刻|回合|轮次|明天|今天|昨天|关于|情况|结果|进行|其他|事务|事情|一下|对方|我们|他们|对话|是否|为了|那个|这次|这个|原来|一个/gu, ' ');
    const words = new Set(value.match(/[a-z][a-z0-9_-]{2,}/g) ?? []);
    for (const pair of value.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) {
        if (!/^[的了和将给要在时后前是已把有]|[的了]$/u.test(pair[1])) words.add(pair[1]);
    }
    return words;
}

function outcomeMatches(clause, outcome) {
    if (uncertain.test(clause) || noProgress.test(clause)) return false;
    if (outcome === 'failed') {
        return failure.test(clause) && !/没有失败|未失败|不会失败|并非失败|不算失败/u.test(clause);
    }
    if (deferred.test(clause) || failure.test(clause)) return false;
    if (outcome === 'cancelled') return cancel.test(clause);
    return outcome === 'done' && !cancel.test(clause) && success.test(clause);
}

/**
 * Require evidence in the current turn. The model's reason and short ID
 * must not be used as substitutes for source text. Ambiguous tasks stay open.
 */
export function canResolveTask({ subject, turn, outcome, reason, player = '', alternatives = [] }) {
    if (![subject, turn, reason].every(s => typeof s === 'string' && s.trim()) || noProgress.test(reason)) return false;
    const clean = turn.replace(/【(?:用户|角色)·[^】]*】|\[M\d+-P\d+\]/gu, ' ');
    const terms = tokens(subject, player);
    const required = actions.filter(re => re.test(subject));
    const clauses = clean.split(/[，,。；;！!\n]|(?<=[？?])/u).map(s => s.trim()).filter(Boolean);
    return clauses.some((clause, index) => {
        if (!outcomeMatches(clause, outcome)) return false;
        const matching = required.filter(re => re.test(clause));
        if (required.includes(investigate) && /确认.{1,16}(?:来自|是由|原因)/u.test(clause)) matching.push(investigate);
        const here = tokens(clause, player);
        if (outcome === 'failed' && matching.length && index && /^.{0,4}失败$/u.test(clause)) {
            for (const term of tokens(clauses[index - 1], player)) here.add(term);
        }
        const overlap = [...terms].some(token => here.has(token));
        if (outcome === 'done' && required.length && !matching.length) return false;
        if (overlap) {
            // A shared name alone should not choose between two pending tasks.
            const score = set => [...set].filter(token => here.has(token)).length;
            const hits = score(terms);
            return !alternatives.some(other => score(tokens(other, player)) >= hits &&
                (!matching.length || matching.some(re => re.test(other))));
        }
        // A short reply such as "已寄出" is attributable only to one distinct action.
        if (outcome !== 'done' || !matching.length || alternatives.length || here.size) return false;
        return /^(?:已|已经)(?:寄出|签收|发货|备好|缴清|付清|结清|归还|办妥|领取|登记)了?[。！!]?$/u.test(clause);
    });
}
