import { text } from "../../text/styled";
import { cachedCommandValue } from "../commandRunner";
import { defineWidget } from "../define";

const BATTERY_REFRESH_INTERVAL_MS = 30_000;
const BATTERY_CACHE_CWD = "/";

const MACOS_BATTERY_PROBE = `pmset -g batt | awk '
{
  for (i = 1; i <= NF; i++) {
    if ($i ~ /^[0-9]+%;$/) {
      pct = $i
      sub(/%;$/, "", pct)
      pct += 0
      if (pct >= 0 && pct <= 100) {
        suffix = (tolower($0) ~ /; charging;/) ? "+" : ""
        print pct "%" suffix
        exit
      }
    }
  }
}'`;

export const LINUX_BATTERY_PROBE = `now_total=0
full_total=0
weighted_available=0
weighted_complete=1
weighted_family=
battery_count=0
fallback_capacity=
suffix=

for battery in /sys/class/power_supply/BAT*; do
  [ -d "$battery" ] || continue
  battery_count=$((battery_count + 1))
  weighted_battery=0

  if [ -r "$battery/status" ]; then
    IFS= read -r status < "$battery/status" || status=
    [ "$status" = "Charging" ] && suffix=+
  fi

  if [ -z "$fallback_capacity" ] && [ -r "$battery/capacity" ]; then
    IFS= read -r capacity < "$battery/capacity" || capacity=
    case "$capacity" in ''|*[!0-9]*) capacity= ;; esac
    if [ -n "$capacity" ] && [ "$capacity" -le 100 ]; then
      fallback_capacity=$capacity
    fi
  fi

  if [ -r "$battery/energy_now" ] && [ -r "$battery/energy_full" ]; then
    IFS= read -r energy_now < "$battery/energy_now" || energy_now=
    IFS= read -r energy_full < "$battery/energy_full" || energy_full=
    case "$energy_now" in ''|*[!0-9]*) energy_now= ;; esac
    case "$energy_full" in ''|*[!0-9]*) energy_full= ;; esac
    if [ -n "$energy_now" ] && [ -n "$energy_full" ]; then
      weighted_available=1
      weighted_battery=1
      [ -n "$weighted_family" ] || weighted_family=energy
      if [ "$weighted_family" = "energy" ]; then
        now_total=$((now_total + energy_now))
        full_total=$((full_total + energy_full))
      else
        weighted_complete=0
      fi
    fi
  fi

  if [ "$weighted_battery" -eq 0 ] && [ -r "$battery/charge_now" ] && [ -r "$battery/charge_full" ]; then
    IFS= read -r charge_now < "$battery/charge_now" || charge_now=
    IFS= read -r charge_full < "$battery/charge_full" || charge_full=
    case "$charge_now" in ''|*[!0-9]*) charge_now= ;; esac
    case "$charge_full" in ''|*[!0-9]*) charge_full= ;; esac
    if [ -n "$charge_now" ] && [ -n "$charge_full" ]; then
      weighted_available=1
      weighted_battery=1
      [ -n "$weighted_family" ] || weighted_family=charge
      if [ "$weighted_family" = "charge" ]; then
        now_total=$((now_total + charge_now))
        full_total=$((full_total + charge_full))
      else
        weighted_complete=0
      fi
    fi
  fi

  [ "$weighted_battery" -eq 1 ] || weighted_complete=0
done

percentage=
if [ "$battery_count" -eq 1 ]; then
  percentage=$fallback_capacity
elif [ "$weighted_available" -eq 1 ] && [ "$weighted_complete" -eq 1 ]; then
  if [ "$full_total" -gt 0 ]; then
    percentage=$((now_total * 100 / full_total))
  fi
else
  percentage=$fallback_capacity
fi

case "$percentage" in ''|*[!0-9]*) percentage= ;; esac
if [ -n "$percentage" ] && [ "$percentage" -le 100 ]; then
  printf '%s%%%s\\n' "$percentage" "$suffix"
fi`;

function batteryProbe(platform: NodeJS.Platform): string | null {
  if (platform === "darwin") {
    return MACOS_BATTERY_PROBE;
  }
  if (platform === "linux") {
    return LINUX_BATTERY_PROBE;
  }
  return null;
}

function validBatteryReading(raw: string): string {
  const match = raw.trim().match(/^(\d{1,3})%(\+)?$/);
  if (!match) {
    return "";
  }
  const percentage = Number(match[1]);
  if (percentage < 0 || percentage > 100) {
    return "";
  }
  return `${percentage}%${match[2] ?? ""}`;
}

export default defineWidget({
  type: "battery",
  color: "state_idle",
  icons: ["battery"],
  options: { icon: { kind: "boolean", default: true, doc: "Draw the battery glyph." } },
  render: (_widget, ctx) => {
    const probe = batteryProbe(ctx.runtime.platform());
    if (!probe) {
      return [];
    }

    const cached = cachedCommandValue({
      shell: probe,
      cwd: BATTERY_CACHE_CWD,
      intervalMs: BATTERY_REFRESH_INTERVAL_MS,
      readingStore: ctx.readingStore,
    });
    const reading = validBatteryReading(cached);
    if (!reading) {
      return [];
    }

    return [text(`${ctx.glyph("battery")}${reading}`)];
  },
});
