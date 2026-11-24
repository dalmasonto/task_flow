/// shadcn's date picker (Popover + Calendar) for `YYYY-MM-DD` values, and a
/// date-time variant (Calendar + a time Input) for `YYYY-MM-DDTHH:mm`, the
/// same strings the native inputs they replace produced. `name` adds a hidden
/// input so uncontrolled forms reading FormData keep working.
import { useState } from "react"
import { CalendarIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

const pad = (n: number) => String(n).padStart(2, "0")
const toDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
/// "2026-11-25" as a LOCAL date (new Date("2026-11-25") would be UTC midnight).
function parseDay(v: string | null | undefined): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v ?? "")
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined
}
const label = (d: Date, withYear: boolean) =>
  d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) })

type Common = {
  id?: string
  name?: string
  placeholder?: string
  className?: string
  disabled?: boolean
  "aria-label"?: string
  /// Show a clear button when set (default true).
  clearable?: boolean
}

export function DatePicker({
  value,
  defaultValue,
  onChange,
  id,
  name,
  placeholder = "Pick a date",
  className,
  disabled,
  clearable = true,
  ...rest
}: Common & { value?: string; defaultValue?: string; onChange?: (v: string) => void }) {
  const [inner, setInner] = useState(defaultValue ?? "")
  const current = value ?? inner
  const [open, setOpen] = useState(false)
  const date = parseDay(current)
  const set = (v: string) => {
    if (value === undefined) setInner(v)
    onChange?.(v)
  }
  return (
    <div className={cn("relative", className)}>
      {name ? <input type="hidden" name={name} value={current} /> : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              id={id}
              variant="outline"
              disabled={disabled}
              aria-label={rest["aria-label"]}
              className={cn("h-full min-h-8 w-full justify-start gap-2 px-3 font-normal", !date && "text-muted-foreground", clearable && date && "pr-8")}
            />
          }
        >
          <CalendarIcon className="size-4 text-muted-foreground" aria-hidden />
          <span className="truncate">{date ? label(date, date.getFullYear() !== new Date().getFullYear()) : placeholder}</span>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="single"
            selected={date}
            defaultMonth={date}
            captionLayout="dropdown"
            onSelect={(d) => {
              set(d ? toDay(d) : "")
              setOpen(false)
            }}
          />
        </PopoverContent>
      </Popover>
      {clearable && date && !disabled ? (
        <button
          type="button"
          aria-label="Clear date"
          onClick={() => set("")}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      ) : null}
    </div>
  )
}

/// Date + time; the value is `YYYY-MM-DDTHH:mm` (local), or "".
export function DateTimePicker({
  value,
  onChange,
  className,
  disabled,
  ...rest
}: Common & { value: string; onChange: (v: string) => void }) {
  const [day, time = ""] = value ? value.split("T") : ["", ""]
  return (
    <div className={cn("flex gap-2", className)}>
      <DatePicker
        {...rest}
        disabled={disabled}
        className="min-w-0 flex-1"
        value={day}
        onChange={(d) => onChange(d ? `${d}T${time.slice(0, 5) || "09:00"}` : "")}
      />
      <Input
        type="time"
        aria-label="Time"
        disabled={disabled || !day}
        value={time.slice(0, 5)}
        onChange={(e) => day && onChange(`${day}T${e.target.value || "00:00"}`)}
        className="w-28 shrink-0 bg-background [&::-webkit-calendar-picker-indicator]:hidden"
      />
    </div>
  )
}
