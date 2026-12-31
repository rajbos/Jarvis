import { useEffect, useRef, useState } from 'preact/hooks';
import { isIpcError, type UsageHistoryMetric, type UsageHistoryRange } from '../types';
import { chartY, hourlyLowPoints, historyBands, limitSeverity, sparklineScale } from './usage-history-chart';
import { formatNumber } from './utils';
import { startPolling } from './polling';

const W = 280;
const H = 26;
const PAD = 2;

/** Loads stored usage history for a status-bar flyout and refreshes it every 2 minutes. */
export function useUsageHistory(metric: UsageHistoryMetric, rangeMs: () => number): UsageHistoryRange | null {
  const [data, setData] = useState<UsageHistoryRange | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await window.jarvis.getUsageHistory(metric, rangeMs());
        if (!cancelled && !isIpcError(res)) setData(res);
      } catch {
        // A missing sparkline is fine; the flyout still shows the current numbers.
      }
    };
    void load();
    const stop = startPolling(load, 2 * 60 * 1000);
    return () => { cancelled = true; stop(); };
  }, [metric]);
  return data;
}

interface SparklineProps {
  history: UsageHistoryRange | null;
  series: string;
  color: string;
  /**
   * `remaining`: line follows each slot's lowest value, as a share of its limit (0–100%).
   * `used`: line follows each slot's highest raw value, scaled to the highest value seen,
   * so the limit never flattens the curve.
   */
  mode: 'remaining' | 'used';
  /** Short caption on the left, e.g. "48h". */
  caption: string;
  title: string;
  /**
   * Rate-limit view (`remaining` mode only): hover shows the values, the lowest value of each
   * hour gets a dot (the lowest overall also a label), and slots with under 1000 remaining
   * (orange) or none left (red) get a vertical bar.
   */
  annotate?: boolean;
}

const formatTime = (at: number) => new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/** Tiny history chart for one series, sized to sit under a flyout row. */
export function Sparkline({ history, series, color, mode, caption, title, annotate = false }: SparklineProps) {
  const plotRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ slotIndex: number; f: number } | null>(null);
  const slots = history?.slots ?? [];
  const scale = sparklineScale(slots, series, mode);
  const segments = history
    ? historyBands(slots, series, history.start, history.end, W - 2 * PAD, H - 2 * PAD, history.slotMs, scale)
    : [];
  const hasLine = segments.some((seg) => seg.length > 0);
  const y = (p: { yMin: number; yMax: number }) => (mode === 'remaining' ? p.yMin : p.yMax) + PAD;

  const rich = annotate && mode === 'remaining' && history !== null && hasLine;
  if (rich) return (
    <div class="bg-sparkline bg-sparkline--rich">
      <span class="bg-sparkline-caption">{caption}</span>
      <RichPlot history={history} series={series} color={color} title={title} plotRef={plotRef} hover={hover} setHover={setHover} segments={segments} />
    </div>
  );

  return (
    <div class="bg-sparkline" title={title}>
      <span class="bg-sparkline-caption">{caption}</span>
      {hasLine ? (
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={title}>
          <line class="bg-ratelimit-grid" x1={0} x2={W} y1={H - PAD} y2={H - PAD} />
          {segments.map((seg, i) => (
            seg.length === 1
              ? <circle key={i} cx={seg[0].x + PAD} cy={y(seg[0])} r={2} fill={color} />
              : (
                <polyline
                  key={i}
                  points={seg.map((p) => `${p.x + PAD},${y(p)}`).join(' ')}
                  fill="none"
                  stroke={color}
                  stroke-width={1.5}
                  stroke-linejoin="round"
                  stroke-linecap="round"
                  vector-effect="non-scaling-stroke"
                />
              )
          ))}
        </svg>
      ) : (
        <span class="bg-sparkline-empty">{history ? 'collecting data…' : ''}</span>
      )}
    </div>
  );
}

const HOUR_MS = 60 * 60 * 1000;
const HEIGHT = 44;

function RichPlot({ history, series, color, title, plotRef, hover, setHover, segments }: {
  history: UsageHistoryRange;
  series: string;
  color: string;
  title: string;
  plotRef: { current: HTMLDivElement | null };
  hover: { slotIndex: number; f: number } | null;
  setHover: (h: { slotIndex: number; f: number } | null) => void;
  segments: ReturnType<typeof historyBands>;
}) {
  const { slots, start, end } = history;
  const span = Math.max(1, end - start);
  const xPct = (at: number) => ((((at - start) / span) * (W - 2 * PAD)) + PAD) / W * 100;
  const yPct = (value: number, limit: number | null) => ((chartY(value, limit, HEIGHT - 2 * PAD) + PAD) / HEIGHT) * 100;
  const lows = hourlyLowPoints(slots, series);
  const lowest = lows.reduce<typeof lows[number] | null>((m, l) => (m === null || l.value < m.value ? l : m), null);
  const hourLowOf = (slotIndex: number) => {
    const slot = slots[slotIndex];
    const hour = Math.floor((slot.from + slot.to) / 2 / HOUR_MS) * HOUR_MS;
    return lows.find((l) => l.hour === hour) ?? null;
  };

  const onMove = (e: MouseEvent) => {
    const el = plotRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const f = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const t = start + f * span;
    let best = -1;
    let bestDist = Infinity;
    slots.forEach((slot, i) => {
      if (!slot.series[series]) return;
      const d = Math.abs((slot.from + slot.to) / 2 - t);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    // Further than a few slots from any sample: the app was closed, nothing to show.
    if (best < 0 || bestDist > Math.max(history.slotMs * 2, 6 * 60 * 1000)) { setHover(null); return; }
    setHover({ slotIndex: best, f });
  };

  const hovered = hover ? slots[hover.slotIndex]?.series[series] : null;
  const hoveredSlot = hover ? slots[hover.slotIndex] : null;
  const hourLow = hover ? hourLowOf(hover.slotIndex) : null;
  const cursorAt = hoveredSlot ? (hoveredSlot.from + hoveredSlot.to) / 2 : 0;
  const side = hover && hover.f < 0.25 ? 'start' : hover && hover.f > 0.75 ? 'end' : 'mid';
  const pct = (v: number, limit: number | null) => (limit ? ` (${Math.round((v / limit) * 100)}%)` : '');

  return (
    <div ref={plotRef} class="bg-sparkline-plot" role="img" aria-label={title} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      {slots.map((slot, i) => {
        const v = slot.series[series];
        const severity = v ? limitSeverity(v.min, v.limit) : null;
        if (!v || !severity) return null;
        return (
          <span
            key={i}
            class={`bg-sparkline-bar bg-sparkline-bar--${severity}`}
            style={{ left: `${xPct(slot.from) - PAD / W * 100}%`, width: `max(2px, ${(slot.to - slot.from) / span * (W - 2 * PAD) / W * 100}%)` }}
          />
        );
      })}
      <svg viewBox={`0 0 ${W} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <line class="bg-ratelimit-grid" x1={0} x2={W} y1={HEIGHT - PAD} y2={HEIGHT - PAD} />
        {segments.map((seg, i) => (
          <polyline
            key={i}
            points={seg.map((p) => `${p.x + PAD},${chartY(slots[p.slotIndex].series[series].min, slots[p.slotIndex].series[series].limit, HEIGHT - 2 * PAD) + PAD}`).join(' ')}
            fill="none"
            stroke={color}
            stroke-width={1.5}
            stroke-linejoin="round"
            stroke-linecap="round"
            vector-effect="non-scaling-stroke"
          />
        ))}
      </svg>
      {lows.map((l) => {
        const severity = limitSeverity(l.value, l.limit);
        return (
          <span
            key={l.hour}
            class={`bg-sparkline-low${severity ? ` bg-sparkline-low--${severity}` : ''}`}
            style={{ left: `${xPct(l.at)}%`, top: `${yPct(l.value, l.limit)}%` }}
          />
        );
      })}
      {lowest && (
        <span class="bg-sparkline-lowlabel" style={{ left: `${xPct(lowest.at)}%`, top: `${yPct(lowest.value, lowest.limit)}%` }}>
          ↓ {formatNumber(lowest.value)}
        </span>
      )}
      {hover && hovered && hoveredSlot && (
        <>
          <span class="bg-sparkline-cursor" style={{ left: `${xPct(cursorAt)}%` }} />
          <div class={`bg-sparkline-tip bg-sparkline-tip--${side}`} style={{ left: `${hover.f * 100}%` }}>
            <div>{formatTime(hoveredSlot.from)} – {new Date(hoveredSlot.to).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
            <div>
              Lowest <strong>{formatNumber(hovered.min)}</strong>{hovered.limit ? ` / ${formatNumber(hovered.limit)}` : ''}{pct(hovered.min, hovered.limit)}
              {hovered.max !== hovered.min && <> · highest {formatNumber(hovered.max)}</>}
            </div>
            {hourLow && <div class="bg-sparkline-tip-hour">Lowest this hour: {formatNumber(hourLow.value)} at {new Date(hourLow.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>}
          </div>
        </>
      )}
    </div>
  );
}
