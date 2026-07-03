import type { IssueMode } from "./github-controls.js";

type ActiveIssue = {
  number: number;
  mode: IssueMode;
  title: string;
  startedAt: number;
};

type CliStatusOptions = {
  pollIntervalMs: number;
  repo: string;
  provider: string;
};

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  red: "\x1b[31m",
} as const;

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 1)}…`;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (minutes > 0) {
    return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
  }

  return `${seconds}s`;
}

function modeLabel(mode: IssueMode): string {
  return mode === "plan" ? "plan" : "dev";
}

export class CliStatus {
  private readonly pollIntervalMs: number;
  private readonly repo: string;
  private readonly provider: string;
  private readonly interactive: boolean;
  private readonly activeIssues = new Map<number, ActiveIssue>();
  private timer: NodeJS.Timeout | null = null;
  private spinnerFrame = 0;
  private nextPollAt = 0;
  private pollInProgress = false;
  private statusLines = 0;
  private stopped = false;

  constructor(options: CliStatusOptions) {
    this.pollIntervalMs = options.pollIntervalMs;
    this.repo = options.repo;
    this.provider = options.provider;
    this.interactive = Boolean(process.stdout.isTTY);
  }

  start(): void {
    if (!this.interactive || this.timer) {
      return;
    }

    process.stdout.write("\x1b[?25l");
    process.on("SIGINT", this.handleSigint);
    process.on("SIGTERM", this.handleSigint);

    this.scheduleNextPoll(Date.now());
    this.timer = setInterval(() => {
      this.render();
    }, 100);
  }

  stop(): void {
    if (this.stopped) {
      return;
    }

    this.stopped = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    process.off("SIGINT", this.handleSigint);
    process.off("SIGTERM", this.handleSigint);

    if (this.interactive) {
      this.clearStatus();
      process.stdout.write("\x1b[?25h");
    }
  }

  scheduleNextPoll(fromMs: number = Date.now()): void {
    this.nextPollAt = fromMs + this.pollIntervalMs;
    if (this.interactive) {
      this.render();
    }
  }

  setPollInProgress(inProgress: boolean): void {
    this.pollInProgress = inProgress;
    if (this.interactive) {
      this.render();
    }
  }

  trackIssue(issue: { number: number; title: string }, mode: IssueMode): void {
    this.activeIssues.set(issue.number, {
      number: issue.number,
      mode,
      title: issue.title,
      startedAt: Date.now(),
    });

    if (this.interactive) {
      this.render();
    } else {
      console.log(`Working on #${issue.number} (${modeLabel(mode)}): ${issue.title}`);
    }
  }

  untrackIssue(issueNumber: number): void {
    this.activeIssues.delete(issueNumber);
    if (this.interactive) {
      this.render();
    }
  }

  info(message: string): void {
    this.emit(message, "info");
  }

  success(message: string): void {
    this.emit(message, "success");
  }

  warn(message: string): void {
    this.emit(message, "warn");
  }

  error(message: string): void {
    this.emit(message, "error", process.stderr);
  }

  banner(details: string): void {
    if (!this.interactive) {
      console.log(details);
      return;
    }

    this.clearStatus();
    process.stdout.write(
      `${COLORS.bold}${COLORS.cyan}github-issue-bot${COLORS.reset} ${COLORS.dim}${this.repo}${COLORS.reset}\n`,
    );
    process.stdout.write(`${COLORS.dim}${details}${COLORS.reset}\n\n`);
    this.render();
  }

  private emit(
    message: string,
    level: "info" | "success" | "warn" | "error",
    stream: NodeJS.WriteStream = process.stdout,
  ): void {
    if (!this.interactive) {
      if (level === "error") {
        console.error(message);
      } else {
        console.log(message);
      }
      return;
    }

    this.clearStatus();

    const prefix =
      level === "success"
        ? `${COLORS.green}✔${COLORS.reset}`
        : level === "warn"
          ? `${COLORS.yellow}!${COLORS.reset}`
          : level === "error"
            ? `${COLORS.red}✖${COLORS.reset}`
            : `${COLORS.blue}•${COLORS.reset}`;

    stream.write(`${prefix} ${message}\n`);
    this.render();
  }

  private handleSigint = (): void => {
    this.stop();
    process.stdout.write("\n");
    process.exit(0);
  };

  private clearStatus(): void {
    if (!this.interactive || this.statusLines === 0) {
      return;
    }

    for (let index = 0; index < this.statusLines; index += 1) {
      process.stdout.write("\x1b[1A\x1b[2K");
    }

    this.statusLines = 0;
  }

  private renderCountdownLine(): string {
    const now = Date.now();
    const remainingMs = Math.max(0, this.nextPollAt - now);
    const elapsedMs = this.pollIntervalMs - remainingMs;
    const progress = Math.min(
      1,
      Math.max(0, elapsedMs / this.pollIntervalMs),
    );
    const barWidth = 24;
    const filled = Math.round(progress * barWidth);
    const bar =
      `${COLORS.cyan}${"█".repeat(filled)}${COLORS.reset}` +
      `${COLORS.dim}${"░".repeat(barWidth - filled)}${COLORS.reset}`;

    const spinner = SPINNER[this.spinnerFrame % SPINNER.length];
    this.spinnerFrame += 1;

    const pollState = this.pollInProgress
      ? `${COLORS.yellow}refreshing${COLORS.reset}`
      : `${COLORS.dim}next refresh in${COLORS.reset} ${COLORS.bold}${formatDuration(remainingMs)}${COLORS.reset}`;

    return (
      `${COLORS.cyan}${spinner}${COLORS.reset} ` +
      `[${bar}] ${pollState} ${COLORS.dim}· ${this.provider}${COLORS.reset}`
    );
  }

  private renderActiveIssuesLines(): string[] {
    if (this.activeIssues.size === 0) {
      return [`${COLORS.dim}No issues in progress${COLORS.reset}`];
    }

    const items = [...this.activeIssues.values()].sort(
      (left, right) => left.startedAt - right.startedAt,
    );

    return items.map((issue, index) => {
      const elapsed = formatDuration(Date.now() - issue.startedAt);
      const modeColor = issue.mode === "plan" ? COLORS.magenta : COLORS.green;
      const prefix =
        index === 0
          ? `${COLORS.bold}Working on${COLORS.reset}  `
          : `${" ".repeat("Working on".length + 2)}`;

      return (
        `${prefix}${COLORS.yellow}◉${COLORS.reset} ` +
        `#${issue.number} ` +
        `${modeColor}${modeLabel(issue.mode)}${COLORS.reset} ` +
        `${COLORS.dim}${elapsed}${COLORS.reset} ` +
        `${truncate(issue.title, 56)}`
      );
    });
  }

  private render(): void {
    if (!this.interactive || this.stopped) {
      return;
    }

    this.clearStatus();

    const lines = [this.renderCountdownLine(), ...this.renderActiveIssuesLines()];

    for (const line of lines) {
      process.stdout.write(`${line}\n`);
    }

    this.statusLines = lines.length;
  }
}
