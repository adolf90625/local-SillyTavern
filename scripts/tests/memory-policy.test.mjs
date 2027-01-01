import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canResolveTask, stripStatusSnapshots } from '../../integrations/memory-policy.mjs';

for (const field of ['当前轮次为 7', '当前分钟逐字确认为七三〇', '现在是 15:11', '当前日期：2026年4月3日', '世界轮次更新为8']) {
    test('remove a labelled snapshot without losing either event ' + field, () => {
        assert.equal(stripStatusSnapshots('已取件，' + field + '。'), '已取件。');
        assert.equal(stripStatusSnapshots(field + '，明早09:30交接。'), '明早09:30交接。');
        assert.equal(stripStatusSnapshots('已取件。' + field + '。送到二楼。'), '已取件。送到二楼。');
    });
}

test('preserve narrative times, deadlines, object counts and text with a similar prefix', () => {
    for (const text of ['明天，09:30交货。', '今晚19:00集合。', '目前有三箱物品。', '当前时间胶囊编号为三号。', '第七轮的收据在这里。']) {
        assert.equal(stripStatusSnapshots(text), text);
    }
});

const verdict = (subject, turn, outcome, reason, alternatives = []) =>
    canResolveTask({ subject, turn, outcome, reason, alternatives });

test('task ID and a plausible reason alone are not a receipt', () => {
    assert.equal(verdict('报名体检', '资料费付清了。', 'done', '已完成体检'), false);
    assert.equal(verdict('准备资料', '资料费付清了。', 'done', '资料已付清'), false);
    assert.equal(verdict('拆开包裹检查', '包裹已经寄出。', 'done', '包裹已寄出'), false);
    assert.equal(verdict('寄出说明书', '还没寄出说明书。', 'done', '已寄出'), false);
    assert.equal(verdict('确认订单', '订单确认了吗？', 'done', '确认了'), false);
});

test('do not attach unrelated outcomes across clauses', () => {
    assert.equal(verdict('检查门锁', '门锁还没检查。已完成另一个订单。', 'done', '已经完成'), false);
    assert.equal(verdict('调查树影', '树影还在，取消了下一班车。', 'cancelled', '已经取消'), false);
    assert.equal(verdict('调查树影', '正在调查树影。', 'failed', '本轮未提及'), false);
});

test('negation and intent leave a matching task open', () => {
    for (const text of ['我不打算取消', '我不想取消', '不用取消', '考虑取消', '我不会取消', '别取消', '不要取消']) {
        assert.equal(verdict('调查树影', text + '树影调查。', 'cancelled', '取消了'), false);
    }
    assert.equal(verdict('调查树影', '树影调查取消不了。', 'cancelled', '取消了'), false);
});

test('explicit cancellation, failure and completion remain supported', () => {
    assert.equal(verdict('到店取货', '双方取消了到店取货。', 'cancelled', '因为时间未确认'), true);
    assert.equal(verdict('调查树影', '树影调查失败。', 'failed', '调查未完成'), true);
    assert.equal(verdict('支付资料费', '已经付清资料费。', 'done', '已结清'), true);
    assert.equal(verdict('寄出说明书', '已寄出。', 'done', '已寄出'), true);
    assert.equal(verdict('寄出说明书', '已寄出。', 'done', '已寄出', ['寄出包裹']), false);
});
