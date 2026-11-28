// BUDG-46 AC-1: accessible inline calendar for the Year Plan "Due date". A field button that shows the
// date and toggles an inline grid (no overlay, no OK button: choosing a day is the only confirmation).
// Existing components and classes only (Pressable, Text, the AppInput look, the AppButton look).
import { MaterialCommunityIcons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { clampDate, initialMonth, monthGrid, moveDate, todayLocalIso, type PickerKey } from '@/lib/rules/calendar';
import { cn } from '@/lib/cn';

const WEB = Platform.OS === 'web';
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DAY_SHORT = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const KEYS: PickerKey[] = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];

const parts = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
};
/** "Friday 31 December 2027" from integers (the weekday comes from UTC arithmetic on the integers: no time zone shift). */
export function longDateLabel(iso: string) {
  const { y, m, d } = parts(iso);
  const wd = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  return `${DAY_NAMES[wd]} ${d} ${MONTH_NAMES[m - 1]} ${y}`;
}
const shortLabel = (iso: string) => {
  const { y, m, d } = parts(iso);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
};
const monthLabel = (ym: string) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** The sheet's focus trap and the unmounting of the focused cell can both steal focus a moment later: retry until it sticks. */
function focusWhenReady(id: string, scope?: HTMLElement | null) {
  if (!WEB) return;
  const attempt = () => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.focus();
    return el;
  };
  attempt();
  // A few frames more (about 160 ms), only while focus sits on the body, a plain container or inside this picker:
  // a field the user tabbed to is never pulled back.
  let frames = 0;
  const tick = () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && a.id === id) return;
    const free = !a || a === document.body || Boolean(scope?.contains(a)) || !a.matches('input, textarea, select, button, a[href], [role="combobox"]');
    if (free) attempt();
    if (++frames < 10) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

type Props = {
  /** 'YYYY-MM-DD' or '' when nothing is chosen yet. */
  value: string;
  onChange: (iso: string) => void;
  min: string;
  max: string;
  planYear: number;
  startExpanded: boolean;
  /** id of the help/Budget-in text that describes the field. */
  describedBy?: string;
  testID?: string;
};

export function DatePickerField({ value, onChange, min, max, planYear, startExpanded, describedBy, testID = 'date-picker' }: Props) {
  const today = todayLocalIso();
  const inBounds = value && value >= min && value <= max ? value : '';
  const [expanded, setExpanded] = useState(startExpanded);
  const [viewMonth, setViewMonth] = useState(() => initialMonth(planYear, today, inBounds || undefined));
  const [cursor, setCursor] = useState(() => {
    if (inBounds) return inBounds;
    const first = `${initialMonth(planYear, today, inBounds || undefined)}-01`;
    return today.startsWith(first.slice(0, 7)) ? clampDate(today, min, max) : clampDate(first, min, max);
  });
  const [focusReq, setFocusReq] = useState(0);

  const idBase = useMemo(() => `${testID}-day-`, [testID]);
  const buttonId = `${testID}-button`;
  const grid = useMemo(() => monthGrid(Number(viewMonth.slice(0, 4)), Number(viewMonth.slice(5, 7))), [viewMonth]);

  // The value can change from outside (reset when the sheet reopens): follow it.
  useEffect(() => {
    if (inBounds) {
      setViewMonth(inBounds.slice(0, 7));
      setCursor(inBounds);
    }
  }, [inBounds]);

  useEffect(() => {
    if (!WEB || !focusReq || !expanded) return;
    focusWhenReady(`${idBase}${cursor}`, wrapRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusReq]);

  // The button gets focus once the grid has left the DOM (the focused day cell is gone by then, so nothing is left to steal it).
  const wantButtonFocus = useRef(false);
  function focusButton() {
    wantButtonFocus.current = true;
  }
  useEffect(() => {
    if (expanded || !wantButtonFocus.current) return;
    wantButtonFocus.current = false;
    focusWhenReady(buttonId, wrapRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded]);
  function pick(iso: string) {
    onChange(iso);
    setCursor(iso);
    setViewMonth(iso.slice(0, 7));
    setExpanded(false);
    focusButton();
  }
  function step(dir: -1 | 1) {
    const next = moveDate(cursor, dir < 0 ? 'PageUp' : 'PageDown', min, max);
    setCursor(next);
    setViewMonth(next.slice(0, 7));
  }
  // Escape: a native capture listener on the wrapper, so the sheet's own Escape handling (the Modal listens natively) never sees it.
  const wrapRef = useRef<any>(null);
  useEffect(() => {
    const el = wrapRef.current as HTMLElement | null;
    if (!WEB || !expanded || !el?.addEventListener) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !el.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      // RN-web's Modal closes on document keyup Escape: swallow the matching keyup of this one Escape.
      const swallow = (u: KeyboardEvent) => {
        if (u.key !== 'Escape') return;
        u.stopImmediatePropagation();
        u.stopPropagation();
        u.preventDefault();
        window.removeEventListener('keyup', swallow, true);
      };
      window.addEventListener('keyup', swallow, true);
      setTimeout(() => window.removeEventListener('keyup', swallow, true), 1000);
      setExpanded(false);
      focusButton();
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [expanded]);
  function onKeyDown(e: any) {
    const key: string | undefined = e?.key ?? e?.nativeEvent?.key;
    if (!expanded || !key || !KEYS.includes(key as PickerKey)) return;
    if (!(e?.target as HTMLElement | undefined)?.id?.startsWith?.(idBase)) return; // arrows act on the days only
    e.preventDefault?.();
    const next = moveDate(cursor, key as PickerKey, min, max);
    setCursor(next);
    if (next.slice(0, 7) !== viewMonth) {
      setViewMonth(next.slice(0, 7));
      }
    setFocusReq((n) => n + 1);
  }

  const prevOff = viewMonth <= min.slice(0, 7);
  const nextOff = viewMonth >= max.slice(0, 7);

  return (
    <View
      ref={wrapRef}
      testID={testID}
      {...({ dataSet: { localEscape: expanded ? 'open' : 'closed' }, onKeyDown } as object)}
      className="gap-2"
    >
      <Pressable
        nativeID={buttonId}
        testID={`${testID}-button`}
        accessibilityRole="button"
        accessibilityLabel={value ? `Due date, ${longDateLabel(value)}` : 'Due date, not chosen'}
        aria-expanded={expanded}
        aria-haspopup="grid"
        aria-describedby={describedBy}
        onPress={() => setExpanded((v) => !v)}
        className="min-h-11 flex-row items-center justify-between gap-2 rounded-md border border-border bg-input px-3 py-1 lg:min-h-9 dark:border-zinc-800 dark:bg-zinc-800/60"
      >
        <Text className={cn('text-sm', value ? 'text-foreground dark:text-zinc-50' : 'text-muted-foreground dark:text-zinc-400')}>{value ? shortLabel(value) : 'Choose a day'}</Text>
        <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'calendar-month-outline'} size={20} color="#717182" />
      </Pressable>
      {expanded ? (
        <View testID={`${testID}-panel`} className="gap-1 rounded-xl border border-border bg-card p-2 dark:border-zinc-800 dark:bg-zinc-900">
          <View className="flex-row items-center justify-between gap-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous month"
              accessibilityState={{ disabled: prevOff }}
              disabled={prevOff}
              onPress={() => step(-1)}
              testID={`${testID}-prev`}
              className={cn('min-h-11 min-w-11 items-center justify-center lg:min-h-9 lg:min-w-9', prevOff ? 'opacity-40' : undefined)}
            >
              <MaterialCommunityIcons name="chevron-left" size={22} color="#717182" />
            </Pressable>
            <Text className="min-w-0 flex-1 text-center text-sm font-semibold text-foreground dark:text-zinc-50" testID={`${testID}-month`} accessibilityLiveRegion="polite" aria-live="polite">
              {monthLabel(viewMonth)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Following month"
              accessibilityState={{ disabled: nextOff }}
              disabled={nextOff}
              onPress={() => step(1)}
              testID={`${testID}-next`}
              className={cn('min-h-11 min-w-11 items-center justify-center lg:min-h-9 lg:min-w-9', nextOff ? 'opacity-40' : undefined)}
            >
              <MaterialCommunityIcons name="chevron-right" size={22} color="#717182" />
            </Pressable>
          </View>
          <View accessibilityLabel={`Choose a day in ${monthLabel(viewMonth)}`} {...({ role: 'grid' } as object)}>
            <View className="flex-row" {...({ role: 'row' } as object)}>
              {DAY_SHORT.map((d, i) => (
                <View key={d} className="flex-1 items-center py-1" {...({ role: 'columnheader', 'aria-label': DAY_NAMES[i] } as object)}>
                  <Text className="text-xs text-muted-foreground dark:text-zinc-400">{d}</Text>
                </View>
              ))}
            </View>
            {grid.map((week, wi) => (
              <View key={`${viewMonth}-${wi}`} className="flex-row" {...({ role: 'row' } as object)}>
                {week.map((iso, di) => {
                  if (!iso) return <View key={`pad-${di}`} className="flex-1" />;
                  const off = iso < min || iso > max;
                  const selected = iso === value;
                  const isToday = iso === today;
                  return (
                    <Pressable
                      key={iso}
                      nativeID={`${idBase}${iso}`}
                      testID={`${idBase}${iso}`}
                      disabled={off}
                      onPress={() => pick(iso)}
                      accessibilityLabel={longDateLabel(iso)}
                      accessibilityState={{ selected, disabled: off }}
                      className={cn(
                        'min-h-11 flex-1 items-center justify-center rounded-md lg:min-h-9',
                        selected ? 'bg-primary' : isToday ? 'border border-border' : undefined,
                        off ? 'opacity-40' : undefined
                      )}
                      {...({ role: 'gridcell', tabIndex: iso === cursor ? 0 : -1, 'aria-selected': selected, 'aria-current': isToday ? 'date' : undefined } as object)}
                    >
                      <Text className={cn('text-sm', selected ? 'font-semibold text-white' : 'text-foreground dark:text-zinc-50')} style={{ fontVariant: ['tabular-nums'] }}>
                        {Number(iso.slice(8))}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ))}
          </View>

        </View>
      ) : null}
    </View>
  );
}
