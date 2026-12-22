// Draws Smooch balances over time as a step chart and returns a PNG Buffer.
// No database and no Discord in here. canvas is required inside renderBalanceChart only,
// so the pure helpers (ticks, scales, labels, decimation) load without a built canvas.

// ---- look ----

const FULL_SIZE = { width: 1000, height: 560 };
const COMPACT_SIZE = { width: 800, height: 300 };

// an embed shows the image at about half size, so text is drawn big
const FONT_FAMILY = `'Noto Sans CJK JP', sans-serif`;
const TICK_FONT = `22px ${FONT_FAMILY}`;
const LEGEND_FONT = `24px ${FONT_FAMILY}`;

const BACKGROUND = '#f8f3e8'; // flat parchment: texture behind thin lines hurts legibility
const INK = '#2b2118'; // legend names
const MUTED_INK = '#5c4f42'; // tick labels and legend balances
const GRID = '#e3d9c4';
const AXIS = '#b3a386';

const LINE_WIDTH = 4;
const END_DOT = 6; // radius of the dot where each line ends, so a brand-new purse still shows
const HALO_WIDTH = LINE_WIDTH + 4; // a ring of background around each line, so crossings stay readable
const PADDING = 20; // around the edge of the image
const TICK_GAP = 10; // between an axis and its labels
const X_LABEL_GAP = 36; // the least space between two x labels
const LEGEND_GAP = 32; // between the plot and the legend
const LEGEND_ROW = 44;
const SWATCH_WIDTH = 28;
const SWATCH_GAP = 12;
const LEGEND_BALANCE_GAP = 20;

// validated against BACKGROUND with the dataviz palette validator; slots are used in this order
const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const FALLBACK_COLOUR = MUTED_INK; // only past the 8th series, which the commands never draw

// lipstick pink, for the embeds around these charts (/smooches, /profile)
const EMBED_COLOUR = 0xE0457B;

const MAX_LABEL = 14;
const MIN_Y_MAX = 10;

// ---- pure helpers ----

// y axis from 0: { max, step, ticks } with a 1, 2 or 5 × 10ⁿ step giving about target intervals
function niceTicks(max, target = 5) {
    const top = Math.max(MIN_Y_MAX, Number.isFinite(max) ? max : 0);
    const magnitude = 10 ** Math.floor(Math.log10(top / target));
    let best = null;
    for (const scale of [0.1, 1, 10]) {
        for (const mantissa of [1, 2, 5]) {
            const step = Math.max(1, mantissa * magnitude * scale);
            const intervals = Math.ceil(top / step);
            const miss = Math.abs(intervals - target);
            // on a tie, the bigger step (fewer labels) wins
            if (!best || miss < best.miss || (miss === best.miss && step > best.step)) {
                best = { step, intervals, miss };
            }
        }
    }
    const ticks = [];
    for (let i = 0; i <= best.intervals; i++) ticks.push(i * best.step);
    return { max: best.step * best.intervals, step: best.step, ticks };
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_OFFSET_MS = 4 * DAY_MS; // the epoch was a Thursday; weeks start on a Monday

// the x-axis steps, smallest first
const TIME_UNITS = [
    { name: '15min', ms: HOUR_MS / 4 },
    { name: '30min', ms: HOUR_MS / 2 },
    { name: '1h', ms: HOUR_MS },
    { name: '3h', ms: 3 * HOUR_MS },
    { name: '6h', ms: 6 * HOUR_MS },
    { name: '12h', ms: 12 * HOUR_MS },
    { name: '1d', ms: DAY_MS },
    { name: '2d', ms: 2 * DAY_MS },
    { name: '7d', ms: 7 * DAY_MS, offset: WEEK_OFFSET_MS },
    { name: '14d', ms: 14 * DAY_MS, offset: WEEK_OFFSET_MS },
    { name: '1mo', months: 1 },
    { name: '3mo', months: 3 },
    { name: '6mo', months: 6 },
    { name: '1y', months: 12 },
    { name: '2y', months: 24 },
    { name: '5y', months: 60 },
    { name: '10y', months: 120 },
];

// every tick of one unit from from to to (both ends included), on UTC boundaries
function ticksFor(unit, from, to) {
    const start = from.getTime();
    const end = to.getTime();
    const ticks = [];
    if (unit.ms) {
        const offset = unit.offset ?? 0;
        for (let t = Math.ceil((start - offset) / unit.ms) * unit.ms + offset; t <= end; t += unit.ms) {
            ticks.push(new Date(t));
        }
        return ticks;
    }
    // months: the first of a month whose index is a multiple of the step (Jan, Apr, Jul, Oct for 3)
    let month = Math.ceil((from.getUTCFullYear() * 12 + from.getUTCMonth()) / unit.months) * unit.months;
    for (;;) {
        const t = Date.UTC(Math.floor(month / 12), month % 12, 1);
        if (t > end) break;
        if (t >= start) ticks.push(new Date(t));
        month += unit.months;
    }
    return ticks;
}

// { unit, ticks: Date[] }: the smallest step that gives at most target ticks. Past what the
// coarsest step can do, every k-th of its ticks, so there are never more than target (at least 1).
function timeTicks(from, to, target = 6) {
    const most = Math.max(1, Math.floor(target));
    const coarsest = TIME_UNITS[TIME_UNITS.length - 1];
    // skip steps that would give thousands of ticks before counting them
    const span = to.getTime() - from.getTime();
    for (const unit of TIME_UNITS) {
        const roughMs = unit.ms ?? unit.months * 30 * DAY_MS;
        if (unit !== coarsest && span / roughMs > most + 2) continue;
        const ticks = ticksFor(unit, from, to);
        if (ticks.length <= most) return { unit: unit.name, ticks };
        if (unit === coarsest) {
            const every = Math.ceil(ticks.length / most);
            return { unit: unit.name, ticks: ticks.filter((_, i) => i % every === 0) };
        }
    }
    return { unit: coarsest.name, ticks: [] }; // not reached: the coarsest step always returns
}

// 2,500 below ten thousand; 12k, 12.5k and 1.2M above
function formatAmount(n) {
    const abs = Math.abs(n);
    const short = (value, suffix) => `${Number((n / value).toFixed(1))}${suffix}`;
    if (abs >= 1e6) return short(1e6, 'M');
    if (abs >= 1e4) return short(1e3, 'k');
    return Math.round(n).toLocaleString('en-US');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = n => String(n).padStart(2, '0');

// short enough that several fit beside the legend. Always UTC.
// Dec 22 18:00 below a day, Dec 22 for days and weeks, Jan 2026 for months, 2026 for years.
function formatTime(date, unit) {
    const month = MONTHS[date.getUTCMonth()];
    if (/(h|min)$/.test(unit)) return `${month} ${date.getUTCDate()} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
    if (/d$/.test(unit)) return `${month} ${date.getUTCDate()}`;
    if (/y$/.test(unit)) return String(date.getUTCFullYear());
    return `${month} ${date.getUTCFullYear()}`;
}

// no installed font has emoji, so they go; long names are cut to 14 characters. '' if nothing is left.
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d\ufe0f\u20e3]/gu;
function cleanLabel(name) {
    const cleaned = String(name ?? '').replace(EMOJI, '').replace(/\s+/g, ' ').trim();
    const chars = [...cleaned];
    if (chars.length <= MAX_LABEL) return cleaned;
    return `${chars.slice(0, MAX_LABEL - 1).join('').trimEnd()}…`;
}

// thins out a long series: per pixel column keeps the first, lowest, highest and last point, so
// spikes survive. Only when there are more than two points per column.
function decimate(points, from, to, columns) {
    if (points.length <= 2 * columns) return points;
    const start = from.getTime();
    const span = Math.max(1, to.getTime() - start);
    const kept = [];
    let bucket = [];
    let bucketColumn = null;
    const flush = () => {
        if (!bucket.length) return;
        const low = bucket.reduce((a, b) => (b.balance < a.balance ? b : a));
        const high = bucket.reduce((a, b) => (b.balance > a.balance ? b : a));
        // in time order, each once
        const picks = new Set([bucket[0], low, high, bucket[bucket.length - 1]]);
        kept.push(...bucket.filter(point => picks.has(point)));
        bucket = [];
    };
    for (const point of points) {
        const column = Math.min(columns - 1, Math.max(0, Math.floor((point.t.getTime() - start) / span * columns)));
        if (column !== bucketColumn) {
            flush();
            bucketColumn = column;
        }
        bucket.push(point);
    }
    flush();
    return kept;
}

// ---- rendering ----

function strokeLine(ctx, x1, y1, x2, y2) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
}

// series: [{ label, points: [{ t, balance }], colour? }] in legend order (richest first).
// from, to: the x-axis range. compact: 800×300 without a legend, for /profile.
// Returns a PNG Buffer; nothing is written to disk.
function renderBalanceChart({ series = [], from, to, compact = false }) {
    const { createCanvas } = require('canvas');
    const { width, height } = compact ? COMPACT_SIZE : FULL_SIZE;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const start = new Date(from);
    const end = new Date(Math.max(new Date(to).getTime(), start.getTime() + 1));

    const lines = series.map((entry, i) => ({
        label: cleanLabel(entry.label) || '?',
        colour: entry.colour ?? PALETTE[i] ?? FALLBACK_COLOUR,
        points: entry.points ?? [],
    }));
    const showLegend = !compact && lines.length > 1;

    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, width, height);

    // y scale (a loop: spreading a huge series into Math.max would overflow the stack)
    let highest = 0;
    for (const line of lines) {
        for (const point of line.points) if (point.balance > highest) highest = point.balance;
    }
    let y = niceTicks(highest, compact ? 4 : 5);
    // a line exactly on the top edge is hard to see: give it one more half step
    if (highest > 0 && highest >= y.max) y = niceTicks(highest + y.step / 2, compact ? 4 : 5);
    ctx.font = TICK_FONT;
    const yLabels = y.ticks.map(formatAmount);
    const yLabelWidth = Math.max(...yLabels.map(label => ctx.measureText(label).width));
    const textHeight = ctx.measureText('0123456789').actualBoundingBoxAscent;

    // the legend column is measured first, so the plot gets what's left
    let legend = [];
    let legendWidth = 0;
    if (showLegend) {
        ctx.font = LEGEND_FONT;
        legend = lines.map(line => ({
            ...line,
            balance: line.points.length ? line.points[line.points.length - 1].balance.toLocaleString('en-US') : '–',
        }));
        const nameWidth = Math.max(...legend.map(entry => ctx.measureText(entry.label).width));
        const balanceWidth = Math.max(...legend.map(entry => ctx.measureText(entry.balance).width));
        legendWidth = SWATCH_WIDTH + SWATCH_GAP + nameWidth + LEGEND_BALANCE_GAP + balanceWidth;
    }

    const plot = {
        left: PADDING + yLabelWidth + TICK_GAP,
        right: width - PADDING - (showLegend ? legendWidth + LEGEND_GAP : 0),
        top: PADDING + textHeight / 2,
        bottom: height - PADDING - textHeight - TICK_GAP,
    };
    plot.width = plot.right - plot.left;
    plot.height = plot.bottom - plot.top;
    const xOf = t => plot.left + (t - start) / (end - start) * plot.width;
    const yOf = balance => plot.bottom - Math.max(0, balance) / y.max * plot.height; // never below the axis

    // horizontal grid and y labels
    ctx.font = TICK_FONT;
    ctx.lineWidth = 2;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    y.ticks.forEach((tick, i) => {
        const ty = Math.round(yOf(tick));
        if (i > 0) {
            ctx.strokeStyle = GRID;
            strokeLine(ctx, plot.left, ty, plot.right, ty);
        }
        ctx.fillStyle = MUTED_INK;
        ctx.fillText(yLabels[i], plot.left - TICK_GAP, ty);
    });

    // x ticks: as many as fit side by side without rotating. timeTicks never gives more than
    // target, so target shrinks every round and this ends; the guard is a backstop all the same.
    let x;
    for (let target = 12; ; ) {
        x = timeTicks(start, end, target);
        const widest = Math.max(0, ...x.ticks.map(tick => ctx.measureText(formatTime(tick, x.unit)).width));
        if (x.ticks.length <= 2 || x.ticks.length * (widest + X_LABEL_GAP) <= plot.width) break;
        const next = x.ticks.length - 1;
        if (next >= target) break;
        target = next;
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const tick of x.ticks) {
        const tx = Math.round(xOf(tick));
        ctx.strokeStyle = GRID;
        strokeLine(ctx, tx, plot.top, tx, plot.bottom);
        ctx.strokeStyle = AXIS;
        strokeLine(ctx, tx, plot.bottom, tx, plot.bottom + 6);
        // labels near the edges are nudged inside the image
        const label = formatTime(tick, x.unit);
        const half = ctx.measureText(label).width / 2;
        const lx = Math.min(width - PADDING / 2 - half, Math.max(PADDING / 2 + half, tx));
        ctx.fillStyle = MUTED_INK;
        ctx.fillText(label, lx, plot.bottom + TICK_GAP);
    }

    ctx.strokeStyle = AXIS;
    strokeLine(ctx, plot.left, plot.bottom, plot.right, plot.bottom);

    // step lines, clipped to the plot with room for their own width at the edges.
    // The first series is drawn last, so the richest purse sits on top.
    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.left, plot.top - HALO_WIDTH, plot.width + HALO_WIDTH, plot.height + 2 * HALO_WIDTH);
    ctx.clip();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const line of [...lines].reverse()) {
        const points = decimate(line.points, start, end, Math.ceil(plot.width));
        if (!points.length) continue;
        ctx.beginPath();
        let previousY = null;
        for (const point of points) {
            const px = xOf(point.t);
            const py = yOf(point.balance);
            if (previousY === null) {
                ctx.moveTo(px, py);
            } else {
                ctx.lineTo(px, previousY);
                ctx.lineTo(px, py);
            }
            previousY = py;
        }
        ctx.strokeStyle = BACKGROUND;
        ctx.lineWidth = HALO_WIDTH;
        ctx.stroke();
        ctx.strokeStyle = line.colour;
        ctx.lineWidth = LINE_WIDTH;
        ctx.stroke();

        const lastPoint = points[points.length - 1];
        ctx.beginPath();
        ctx.arc(xOf(lastPoint.t), yOf(lastPoint.balance), END_DOT, 0, 2 * Math.PI);
        ctx.fillStyle = line.colour;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = BACKGROUND;
        ctx.stroke();
    }
    ctx.restore();

    // legend: a swatch, the name and the current balance per series, in colour order
    if (showLegend) {
        ctx.font = LEGEND_FONT;
        ctx.textBaseline = 'middle';
        ctx.lineCap = 'round';
        ctx.lineWidth = LINE_WIDTH + 2;
        const left = width - PADDING - legendWidth;
        const top = plot.top + Math.max(0, (plot.height - legend.length * LEGEND_ROW) / 2);
        legend.forEach((entry, i) => {
            const rowY = Math.round(top + (i + 0.5) * LEGEND_ROW);
            ctx.strokeStyle = entry.colour;
            strokeLine(ctx, left + 3, rowY, left + SWATCH_WIDTH - 3, rowY);
            ctx.textAlign = 'left';
            ctx.fillStyle = INK;
            ctx.fillText(entry.label, left + SWATCH_WIDTH + SWATCH_GAP, rowY);
            ctx.textAlign = 'right';
            ctx.fillStyle = MUTED_INK;
            ctx.fillText(entry.balance, width - PADDING, rowY);
        });
    }

    return canvas.toBuffer('image/png');
}

module.exports = {
    PALETTE,
    EMBED_COLOUR,
    niceTicks,
    timeTicks,
    formatAmount,
    formatTime,
    cleanLabel,
    decimate,
    renderBalanceChart,
};
