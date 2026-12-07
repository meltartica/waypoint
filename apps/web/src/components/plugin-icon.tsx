/** The allow-listed plugin icon names. An unknown name falls back rather than failing the sidebar. */
import {
  BookIcon,
  CameraIcon,
  ChartColumnIcon,
  CompassIcon,
  FlagIcon,
  Gamepad2Icon,
  LeafIcon,
  MoonIcon,
  MusicIcon,
  PuzzleIcon,
  SparklesIcon,
  StarIcon,
  SunIcon,
  TargetIcon,
  TimerIcon,
  WandSparklesIcon,
  type LucideIcon,
} from "lucide-react"

const ICONS: Record<string, LucideIcon> = {
  sparkles: SparklesIcon,
  wand: WandSparklesIcon,
  gamepad: Gamepad2Icon,
  book: BookIcon,
  chart: ChartColumnIcon,
  timer: TimerIcon,
  target: TargetIcon,
  music: MusicIcon,
  camera: CameraIcon,
  leaf: LeafIcon,
  moon: MoonIcon,
  sun: SunIcon,
  star: StarIcon,
  flag: FlagIcon,
  compass: CompassIcon,
  puzzle: PuzzleIcon,
}

export function PluginIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? PuzzleIcon
  return <Icon className={className} />
}
