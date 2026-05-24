// Prometheus metrics in pure Node.
//
// In-memory counters, histograms, gauges with .render() that produces
// Prometheus 0.0.4 text exposition. No deps.
//
// Cardinality discipline: only pre-declared label *keys*. Label *values* come
// from a small whitelist (tool names + booleans). Anything user-supplied
// would risk unbounded series — we never accept that here.

interface CounterFamily {
  type: "counter";
  help: string;
  values: Map<string, number>; // key = sortedLabelString, e.g. tool="fs_list",ok="true"
}

interface GaugeFamily {
  type: "gauge";
  help: string;
  value: number;
}

interface HistogramFamily {
  type: "histogram";
  help: string;
  buckets: number[]; // upper bounds, ascending; +Inf appended in render
  // Per-label-set: count, sum, perBucket counts
  series: Map<
    string,
    {
      count: number;
      sum: number;
      buckets: number[]; // same length as buckets[]
    }
  >;
}

type Family = CounterFamily | GaugeFamily | HistogramFamily;

const families = new Map<string, Family>();

// ─── Pre-declared metrics ────────────────────────────────────────────────────

declareCounter("tool_calls_total", "Total tool invocations.");
declareCounter("ssh_connects_total", "SSH connect attempts (ok=true|false).");
declareCounter("ssh_exec_total", "SSH exec calls (ok=true|false).");
declareCounter("ssh_exec_truncated_total", "Exec calls where output overflowed maxBytes.");
declareCounter("ssh_exec_timed_out_total", "Exec calls where wall-clock timeout fired.");
declareCounter("ssh_exec_retries_total", "Exec calls retried due to transient errors.");
declareCounter("audit_log_rotations_total", "Audit log file rotations.");
declareGauge("current_sessions", "Active MCP HTTP sessions (gauge).");
declareGauge("ssh_connected", "Whether the stdio SSH client is currently connected (0/1).");
declareHistogram(
  "tool_duration_seconds",
  "Tool call wall-clock duration in seconds.",
  [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
);

// ─── Registration helpers ────────────────────────────────────────────────────

function declareCounter(name: string, help: string): void {
  families.set(name, { type: "counter", help, values: new Map() });
}

function declareGauge(name: string, help: string): void {
  families.set(name, { type: "gauge", help, value: 0 });
}

function declareHistogram(name: string, help: string, buckets: number[]): void {
  families.set(name, { type: "histogram", help, buckets, series: new Map() });
}

function labelKey(labels?: Record<string, string>): string {
  if (!labels) return "";
  const keys = Object.keys(labels).sort();
  return keys.map((k) => `${k}="${escapeLabelValue(labels[k] ?? "")}"`).join(",");
}

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

// ─── Public API ──────────────────────────────────────────────────────────────

export const metrics = {
  inc(name: string, labels?: Record<string, string>, by = 1): void {
    const f = families.get(name);
    if (!f) return;
    if (f.type === "counter") {
      const k = labelKey(labels);
      f.values.set(k, (f.values.get(k) ?? 0) + by);
    } else if (f.type === "gauge") {
      f.value += by;
    }
  },

  observe(name: string, value: number, labels?: Record<string, string>): void {
    const f = families.get(name);
    if (!f || f.type !== "histogram") return;
    const k = labelKey(labels);
    let s = f.series.get(k);
    if (!s) {
      s = { count: 0, sum: 0, buckets: new Array(f.buckets.length).fill(0) };
      f.series.set(k, s);
    }
    s.count += 1;
    s.sum += value;
    for (let i = 0; i < f.buckets.length; i++) {
      if (value <= f.buckets[i]) s.buckets[i] += 1;
    }
  },

  setGauge(name: string, value: number): void {
    const f = families.get(name);
    if (!f || f.type !== "gauge") return;
    f.value = value;
  },

  /** Reset everything. Tests only. */
  _reset(): void {
    for (const f of families.values()) {
      if (f.type === "counter") f.values.clear();
      else if (f.type === "gauge") f.value = 0;
      else f.series.clear();
    }
  },

  /** Snapshot for unit tests. */
  _snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, f] of families) {
      if (f.type === "counter") {
        out[name] = Object.fromEntries(f.values);
      } else if (f.type === "gauge") {
        out[name] = f.value;
      } else {
        out[name] = Object.fromEntries(
          Array.from(f.series.entries()).map(([k, v]) => [k, { count: v.count, sum: v.sum }]),
        );
      }
    }
    return out;
  },

  render(): string {
    const lines: string[] = [];
    for (const [name, f] of families) {
      lines.push(`# HELP ${name} ${f.help}`);
      lines.push(`# TYPE ${name} ${f.type}`);
      if (f.type === "counter") {
        if (f.values.size === 0) {
          lines.push(`${name} 0`);
        } else {
          for (const [labels, v] of f.values) {
            lines.push(labels ? `${name}{${labels}} ${v}` : `${name} ${v}`);
          }
        }
      } else if (f.type === "gauge") {
        lines.push(`${name} ${f.value}`);
      } else {
        // histogram
        if (f.series.size === 0) {
          // emit empty buckets so scrapers don't choke
          for (const ub of f.buckets) {
            lines.push(`${name}_bucket{le="${ub}"} 0`);
          }
          lines.push(`${name}_bucket{le="+Inf"} 0`);
          lines.push(`${name}_count 0`);
          lines.push(`${name}_sum 0`);
        } else {
          for (const [labels, s] of f.series) {
            const labelPrefix = labels ? `${labels},` : "";
            for (let i = 0; i < f.buckets.length; i++) {
              lines.push(`${name}_bucket{${labelPrefix}le="${f.buckets[i]}"} ${s.buckets[i]}`);
            }
            lines.push(`${name}_bucket{${labelPrefix}le="+Inf"} ${s.count}`);
            const labelSuffix = labels ? `{${labels}}` : "";
            lines.push(`${name}_count${labelSuffix} ${s.count}`);
            lines.push(`${name}_sum${labelSuffix} ${s.sum}`);
          }
        }
      }
    }
    return lines.join("\n") + "\n";
  },
};
