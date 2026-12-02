import { useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/button";
import { Footer } from "@/components/footer";
import { Logo } from "@/components/logo";
import { TryDemoButton } from "@/components/try-demo-button";

const REPO = "https://github.com/shankywho/COGNIFY";

const startTarget = () => (localStorage.getItem("token") ? "/dashboard/workflows" : "/sign-up");

const STEPS = [
  {
    title: "Draw the workflow",
    body: "Connect AI, condition, transform, HTTP and human-approval steps on a canvas.",
  },
  {
    title: "Run it durably",
    body: "Step state is saved in Postgres. If a worker dies, another one resumes after the last finished step.",
  },
  {
    title: "Fix and resume",
    body: "Watch each step live. Retry a failed run from the failed step; finished steps are not run or billed again.",
  },
];

export default function Home() {
  return (
    <div className="dark min-h-screen bg-black text-white antialiased">
      <Nav />
      <main>
        <section className="mx-auto max-w-3xl px-6 pt-24 pb-16 text-center">
          <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl md:text-6xl">
            A durable workflow engine for AI agents: failed runs resume from the failed step.
          </h1>
          <div className="mt-10 flex flex-wrap justify-center gap-3.5">
            <TryDemoButton />
            <Button as="a" href={REPO} size="lg" variant="outline">
              View on GitHub
            </Button>
          </div>
          <p className="mt-4 text-sm text-zinc-500">
            The demo needs no sign-up. It runs three sample workflows.
          </p>
        </section>

        <DemoRecording />

        <section className="border-t border-white/10">
          <div className="mx-auto max-w-5xl px-6 py-20">
            <h2 className="text-2xl font-semibold tracking-tight">How it works</h2>
            <ol className="mt-8 grid gap-8 md:grid-cols-3">
              {STEPS.map((step, i) => (
                <li key={step.title}>
                  <span className="font-mono text-sm text-zinc-500">{i + 1}</span>
                  <h3 className="mt-2 text-lg font-medium">{step.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-zinc-400">{step.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>
      </main>
      <div className="border-t border-white/10">
        <Footer />
      </div>
    </div>
  );
}

/** Shows public/demo.gif (see docs/DEMO_GIF.md); renders nothing until that file exists. */
function DemoRecording() {
  const [missing, setMissing] = useState(false);
  if (missing) return null;
  return (
    <div className="mx-auto max-w-5xl px-6 pb-20">
      <img
        src="/demo.gif"
        alt="A run fails at one step, is retried from that step, and completes."
        onError={() => setMissing(true)}
        className="w-full rounded-2xl border border-white/10"
      />
    </div>
  );
}

export function Nav() {
  return (
    <header className="sticky top-0 z-50 border-b border-white/10 bg-black/85 backdrop-blur-xl">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-6">
        <Logo size={28} />
        <div className="flex items-center gap-4">
          <a href={REPO} target="_blank" rel="noreferrer" className="hidden text-[13px] text-zinc-400 hover:text-white sm:inline">
            GitHub
          </a>
          <Link to="/sign-in" className="text-[13px] text-zinc-400 hover:text-white">
            Sign In
          </Link>
          <Button as={Link} to={startTarget()} size="sm">
            Open app
          </Button>
        </div>
      </div>
    </header>
  );
}
