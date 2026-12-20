/**
 * Model-company logo tile for public data surfaces. Uses the LobeHub icon
 * package where a company has a mark, and a compact initial tile otherwise.
 */
import {
  Anthropic,
  DeepSeek,
  Google,
  Meta,
  Minimax,
  Mistral,
  Moonshot,
  OpenAI,
  Qwen,
  XAI,
  XiaomiMiMo,
  Zhipu,
  type IconType,
} from "@lobehub/icons";
import { cn } from "@/lib/utils";

const MODEL_LOGOS: Record<string, IconType> = {
  Anthropic,
  DeepSeek,
  GLM: Zhipu,
  Google,
  Meta,
  MiniMax: Minimax,
  Mistral,
  Moonshot,
  OpenAI,
  Qwen,
  Xiaomi: XiaomiMiMo,
  xAI: XAI,
};

function companyInitials(company: string): string {
  return company.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "AI";
}

export function ModelLogo({
  company,
  size = 32,
  bare = false,
  className,
}: {
  company: string;
  size?: number;
  bare?: boolean;
  className?: string;
}) {
  const Icon = MODEL_LOGOS[company.trim()];
  return (
    <span
      aria-hidden
      data-slot="model-logo"
      data-company={company}
      className={cn(
        "inline-flex shrink-0 items-center justify-center text-foreground/80",
        !bare && "rounded-[10px] bg-muted/55 ring-1 ring-border/60",
        className,
      )}
      style={{ width: size, height: size }}
    >
      {Icon ? (
        <Icon size={Math.round(size * 0.56)} />
      ) : (
        <span
          className="font-semibold leading-none tracking-tight"
          style={{ fontSize: Math.max(9, Math.round(size * 0.31)) }}
        >
          {companyInitials(company)}
        </span>
      )}
    </span>
  );
}
