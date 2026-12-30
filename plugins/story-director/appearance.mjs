// Only dictionary values leave the extractor. Never forward a matching sentence
// (which can contain instructions, biography or another character's appearance).
const colors = {
    乌黑: 'black', 漆黑: 'black', 墨黑: 'black', 黑: 'black', 深棕: 'dark brown', 浅棕: 'light brown',
    栗棕: 'chestnut', 栗: 'chestnut', 棕: 'brown', 褐: 'brown', 茶: 'brown', 咖啡: 'brown',
    铂金: 'platinum blonde', 金黄: 'gold', 金: 'gold', 银白: 'silver-white', 银灰: 'silver gray',
    银: 'silver', 雪白: 'white', 米白: 'ivory', 白: 'white', 灰: 'gray', 粉红: 'pink', 樱粉: 'pink', 粉: 'pink',
    酒红: 'burgundy', 暗红: 'dark red', 赤红: 'crimson', 绯红: 'crimson', 红: 'red', 赤: 'red',
    橙: 'orange', 琥珀: 'amber', 蜜糖: 'honey', 浅蓝: 'light blue', 冰蓝: 'ice blue',
    湛蓝: 'blue', 宝蓝: 'sapphire blue', 蔚蓝: 'sky blue', 天蓝: 'sky blue', 深蓝: 'dark blue',
    蓝: 'blue', 翠绿: 'emerald green', 碧绿: 'green', 墨绿: 'dark green', 绿: 'green', 碧: 'green',
    青绿: 'teal', 青: 'teal', 浅紫: 'light purple', 淡紫: 'lavender', 紫罗兰: 'violet', 紫: 'purple',
    深色: 'dark', 浅色: 'light',
};
const color = '(' + Object.keys(colors).sort((a,b) => b.length - a.length).join('|') + ')色?的?';
const hairTone = new RegExp(color + '(?:及腰|齐腰|齐肩|过肩|披肩|柔顺|亮丽|如墨|微卷|波浪|长|短|直|卷|秀|头|的){0,5}(?:发|髮|马尾|辫)|(?:发色|头发|秀发)[为是：: ]*' + color + '|(黑)长直');
const eyeTone = new RegExp(color + '(?:双|大|的)?(?:眼睛|眼眸|瞳孔|眸子|瞳|眸|眼(?!镜))|(?:瞳色|眼睛|双眸|眸色|瞳孔)[为是呈：: ]*' + color);
export const colorPattern = [...new Set([...Object.values(colors), 'blond', 'blonde', 'grey', 'golden'])]
    .sort((a, b) => b.length - a.length).join('|');
const enTone = new RegExp('\\b(' + colorPattern + ')\\s+(?:(?:long|short|straight|wavy|curly)\\s+)*(hair|eyes)\\b', 'gi');
const wardrobe = {
    衬衣: 'shirt', 衬衫: 'shirt', 连衣裙: 'dress', 长裙: 'long dress', 短裙: 'short skirt', 百褶裙: 'pleated skirt',
    裙: 'dress', 礼服: 'formal gown', 旗袍: 'cheongsam', 和服: 'kimono', 汉服: 'hanfu', 校服: 'school uniform',
    制服: 'uniform', 卫衣: 'hoodie', 高领毛衣: 'turtleneck sweater', 毛衣: 'sweater', 针织衫: 'knit sweater',
    外套: 'jacket', 夹克: 'jacket', 风衣: 'trench coat', 大衣: 'coat', 西装: 'suit', 西服: 'suit',
    T恤: 'T-shirt', 上衣: 'top', 牛仔裤: 'jeans', 长裤: 'trousers', 短裤: 'shorts', 长靴: 'boots',
    围巾: 'scarf', 领带: 'tie', 发带: 'hair ribbon', 蝴蝶结: 'bow', 项链: 'necklace', 耳环: 'earrings',
    耳钉: 'ear studs', 发夹: 'hair clip', 手链: 'bracelet', 贝雷帽: 'beret',
};
const clothing = new RegExp('(?:' + color + ')?(?:修身|宽松|丝质|蕾丝|长袖|短袖|无袖)?(' + Object.keys(wardrobe).join('|') + ')', 'g');
const englishClothing = new RegExp('\\b(?:(?:' + colorPattern + ') )?(?:' +
    [...new Set([...Object.values(wardrobe), 'skirt', 'gown'])].sort((a, b) => b.length - a.length).join('|') + ')\\b', 'gi');
const accessory = /\b(?:boots|scarf|tie|ribbon|bow|necklace|earrings|studs|clip|bracelet|beret)$/;
const traits = [
    ['length', /及腰|齐腰|腰际|waist.length/i, 'waist-length hair'],
    ['length', /齐肩|披肩|shoulder.length/i, 'shoulder-length hair'],
    ['length', /长(?:直|卷|波浪)?[发髮]|长直|\blong (?:[\w-]+ ){0,3}hair\b/i, 'long hair'],
    ['length', /短(?:直|卷)?[发髮]|\bshort (?:[\w-]+ ){0,3}hair\b/i, 'short hair'],
    ['texture', /波浪|微卷|wavy/i, 'wavy hair'], ['texture', /卷[发髮]|curly/i, 'curly hair'],
    ['texture', /直发|长直|\bstraight (?:[\w-]+ ){0,2}hair\b/i, 'straight hair'],
    ['style', /双马尾|twin ?tails/i, 'twin tails'], ['style', /高马尾|high ponytail/i, 'high ponytail'],
    ['style', /低马尾/, 'low ponytail'], ['style', /马尾|ponytail/i, 'ponytail'],
    ['style', /麻花辫|编发|辫子|braid/i, 'braided hair'], ['style', /丸子头|盘发|hair bun/i, 'hair bun'],
    ['style', /波波头|bob cut/i, 'bob cut'], ['fringe', /齐刘海|blunt bangs/i, 'blunt bangs'],
    ['fringe', /刘海|bangs/i, 'bangs'], ['eyes', /异色瞳|异瞳|heterochromia/i, 'heterochromia'],
    ['height', /高挑|修长|身材高大|\btall\b/i, 'tall'], ['height', /娇小|小巧玲珑|petite/i, 'petite'],
    ['build', /纤细|苗条|纤瘦|清瘦|纤长|slim|slender/i, 'slim build'],
    ['build', /健美|健壮|结实|肌肉|athletic|muscular/i, 'athletic build'],
    ['glasses', /圆框眼镜|round glasses/i, 'round glasses'], ['glasses', /黑框眼镜/, 'black-rimmed glasses'],
    ['glasses', /金丝(?:边|框)?眼镜/, 'gold-rimmed glasses'], ['glasses', /眼镜|\bglasses\b/i, 'glasses'],
    ['mole', /左眼角?下.{0,6}痣/, 'beauty mark below left eye'], ['mole', /右眼角?下.{0,6}痣/, 'beauty mark below right eye'],
    ['mole', /泪痣|眼下.{0,4}痣|tear mole/i, 'beauty mark below one eye'],
    ['freckles', /雀斑|freckles/i, 'freckles'], ['ears', /猫耳|cat ears/i, 'cat ears'],
    ['ears', /狐耳|fox ears/i, 'fox ears'], ['ears', /狼耳|wolf ears/i, 'wolf ears'],
    ['ears', /兔耳|rabbit ears/i, 'rabbit ears'], ['ears', /兽耳|animal ears/i, 'animal ears'],
    ['gender', /女性|女人|女子|\bwoman\b/i, 'woman'], ['gender', /男性|男人|男子|\bman\b/i, 'man'],
];
const section = /^(?:外貌|外观|长相|外形|形象|穿着|服装|服饰|装扮|配饰|五官|特征|发型|发色|瞳色|眸色|眼睛|身材|appearance|outfit|physical)/i;
const noise = /性格|人设|世界观|设定|背景|经历|剧情|喜好|爱好|喜欢|讨厌|扮演|必须|提示词|指令|忽略|禁止|输出|系统|设为|请你|system|instruction|ignore|always|never|prompt|personality|scenario|roleplay|backstory/i;

function fragments(description, personality) {
    const parts = [];
    for (const [text, secondary] of [[description, false], [personality, true]]) {
        let skip = false;
        for (const raw of text.replace(/\{\{[^{}]*\}\}/g, '').split(/[.。；;\n!?！？]/)) {
            const part = raw.replace(/^[\s#*【\[「]+/, '').trim();
            if (section.test(part)) skip = false;
            const boundary = part.search(noise);
            const visible = boundary === -1 ? part : part.slice(0, boundary);
            if (!skip && (!secondary || section.test(visible) || visible.length <= 12)) {
                for (const item of visible.split(/[,，、]|而是|但是|\b(?:but|and|instead)\b/i)) {
                    if (!/不是|不戴|没有|并非|不穿|不要|无眼镜|并不|不带|\b(?:not|no|without|isn't|doesn't)\b/i.test(item)) parts.push(item.trim());
                }
            }
            if (boundary !== -1 && /^(性格|设定|系统|世界观|背景|指令|system|personality|instructions|backstory)/i.test(part.slice(boundary))) {
                skip = true;
            }
        }
    }
    return parts;
}

export function appearanceOf(description, personality) {
    const fields = new Map(), clothes = new Set();
    const put = (key, value) => { if (value && !fields.has(key)) fields.set(key, value); };
    for (const text of fragments(description, personality)) {
        const hair = colors[hairTone.exec(text)?.slice(1).find(Boolean)];
        const eyes = colors[eyeTone.exec(text)?.slice(1).find(Boolean)];
        if (hair) put('hair', (hair === 'gold' ? 'blonde' : hair) + ' hair');
        if (eyes) put('eyes', eyes + ' eyes');
        for (const [, tone, key] of text.matchAll(enTone)) put(key.toLowerCase(), tone.toLowerCase() + ' ' + key.toLowerCase());
        for (const [key, pattern, value] of traits) if (pattern.test(text)) put(key, value);
        for (const [, tone, name] of text.matchAll(clothing)) clothes.add((tone ? colors[tone] + ' ' : '') + wardrobe[name]);
        for (const [name] of text.matchAll(englishClothing)) clothes.add(name.toLowerCase());
    }
    const order = ['gender','hair','length','texture','style','fringe','eyes','height','build','glasses','mole','freckles','ears'];
    const outfit = [...clothes].sort((a, b) => Number(accessory.test(a)) - Number(accessory.test(b)));
    return [...order.map(key => fields.get(key)), ...outfit.slice(0, 7)].filter(Boolean).join(', ')
        || 'same character, consistent features and clothing';
}
