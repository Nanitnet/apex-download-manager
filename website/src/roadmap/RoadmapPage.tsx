import { LogoMark } from "../components/icons";
import { PHASES, UPDATED, type Phase, type Status } from "./data";

const LABEL: Record<Status, string> = {
  shipped: "Shipped",
  now: "Now",
  next: "Next",
  later: "Later",
};

function PhaseRow({ p }: { p: Phase }) {
  const done = p.items.filter((i) => i.done).length;
  return (
    <li className={`rm-phase is-${p.status}`}>
      <div className="rm-when mono">{p.when}</div>
      <div className="rm-rail" aria-hidden="true">
        <span className="rm-dot" />
      </div>
      <section className="rm-card" aria-label={`${p.title}, ${LABEL[p.status]}`}>
        <div className="rm-card-head">
          <h2>{p.title}</h2>
          <span className="rm-pill mono">{LABEL[p.status]}</span>
          {p.status !== "shipped" && p.items.length > 0 && (
            <span className="rm-count mono">
              {done}/{p.items.length}
            </span>
          )}
        </div>
        <p className="rm-summary">{p.summary}</p>
        <ul className="rm-items">
          {p.items.map((i) => (
            <li key={i.text} className={i.done ? "done" : ""}>
              <span className="rm-check" aria-label={i.done ? "Done" : "To do"} />
              <span className="rm-text">{i.text}</span>
              {i.tag && <span className="rm-tag mono">{i.tag}</span>}
            </li>
          ))}
        </ul>
      </section>
    </li>
  );
}

export default function RoadmapPage() {
  return (
    <div className="rm">
      <header className="rm-head">
        <a href="/" className="rm-home" aria-label="Apex Download Manager home">
          <LogoMark size={22} />
        </a>
        <div className="rm-title">
          <h1>Roadmap</h1>
          <p className="rm-sub">
            What shipped, what is being built now, and what comes next. Small
            releases, one change at a time. Updated {UPDATED}.
          </p>
        </div>
      </header>

      <ol className="rm-line">
        {PHASES.map((p) => (
          <PhaseRow key={p.id} p={p} />
        ))}
      </ol>

      <footer className="rm-tail">
        <p>
          Plans move. Anything under Next or Later can change order, and only
          the launch date is fixed. Ideas and bug reports go to GitHub issues.
        </p>
        <a href="/">Back to the front of the house</a>
      </footer>
    </div>
  );
}
