import { useState } from "react";
import { useRailCollapsed } from "../../lib/railPreference";
import { usePlanStore } from "../../store/planStore";
import { InputsScreen, type InputsSection } from "../inputs/InputsScreen";
import { AccountEffectsNotice } from "./AccountEffectsNotice";
import { CashFlowScreen } from "./CashFlowScreen";
import { CommandPalette } from "./CommandPalette";
import { GrowthScreen } from "./GrowthScreen";
import { HistoryScreen } from "./HistoryScreen";
import { IgnoredFilesNotice } from "./IgnoredFilesNotice";
import { LoadFailedScreen } from "./LoadFailedScreen";
import { NoProjection } from "./NoProjection";
import { PlanScreen } from "./PlanScreen";
import { type Destination, Rail } from "./Rail";
import { RefreshScreen } from "./RefreshScreen";
import { ReportMenu } from "./ReportMenu";
import { ReportView } from "./ReportView";
import { ScenariosScreen } from "./ScenariosScreen";
import { StorageSettings } from "./StorageSettings";
import { UnreadableFilesNotice } from "./UnreadableFiles";
import { WelcomeScreen } from "./WelcomeScreen";
import { WhatIfScreen } from "./WhatIfScreen";

// Application shell: labelled, collapsible rail on the left, then a header and one destination.
//
// Monte Carlo is no longer a mode. It is an additive overlay that paints the
// percentile band onto the same chart, so the fan is read against the plan
// rather than replacing it — and it is toggled from that chart's own card
// header, not from here, because it changes nothing anywhere else. Comparison
// lives inside the Scenarios destination, below the scenario list, rather than
// as a separate toggle.
//
// What stays in this header is what is genuinely global: the scenario
// identity, and the dollar basis every screen reads.

/** Which destinations are made of the open plan's figures. Those have nothing
 * to show while it can't project, and `NoProjection` stands in for them. The
 * rest are how the user fixes the plan or leaves it, so they always work. */
const NEEDS_PROJECTION: Record<Destination, boolean> = {
  plan: true,
  cashflow: true,
  growth: true,
  history: true,
  whatif: true,
  inputs: false,
  refresh: false,
  scenarios: false,
};

export function Dashboard() {
  const plan = usePlanStore((s) => s.plan);
  const projection = usePlanStore((s) => s.projection);
  const projectionError = usePlanStore((s) => s.projectionError);
  const projecting = usePlanStore((s) => s.projecting);
  const error = usePlanStore((s) => s.error);
  const loadFailure = usePlanStore((s) => s.loadFailure);
  const realDollars = usePlanStore((s) => s.realDollars);
  const setRealDollars = usePlanStore((s) => s.setRealDollars);
  const scenarios = usePlanStore((s) => s.scenarios);
  const switchScenario = usePlanStore((s) => s.switchScenario);
  const updatePlan = usePlanStore((s) => s.updatePlan);
  const initialized = usePlanStore((s) => s.initialized);

  const [destination, setDestination] = useState<Destination>("plan");
  // Lifted above InputsScreen so the selected sub-destination survives
  // navigating away to Plan/Cash flow and back, rather than resetting to
  // People every time the screen remounts.
  const [inputsSection, setInputsSection] = useState<InputsSection>("people");
  const [storageOpen, setStorageOpen] = useState(false);
  const [locationNotice, setLocationNotice] = useState<string | null>(null);
  const [reportMenuOpen, setReportMenuOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [railCollapsed, toggleRailCollapsed] = useRailCollapsed();
  const [paletteOpen, setPaletteOpen] = useState(false);

  const settings = (
    <StorageSettings
      open={storageOpen}
      onClose={() => {
        setStorageOpen(false);
        setLocationNotice(null);
      }}
      locationNotice={locationNotice}
      onLocationNotice={setLocationNotice}
    />
  );

  // The plans couldn't be read, so the user may well have some.
  if (!plan && loadFailure) {
    return (
      <>
        <LoadFailedScreen
          failure={loadFailure}
          onOpenSettings={() => setStorageOpen(true)}
        />
        {settings}
      </>
    );
  }

  // No plan, and we have finished looking: a fresh install, or the user
  // just deleted their last scenario. That is a destination, not a failure
  // — the app does not invent a household to fill the screen (#103).
  if (!plan && initialized) {
    return (
      <>
        <WelcomeScreen onOpenSettings={() => setStorageOpen(true)} />
        {settings}
      </>
    );
  }

  // Still reading, or the first projection is on its way. Once that has ended
  // the shell shows however it went: without it, a scenario that can't
  // project could be neither fixed nor left (#246).
  if (!plan || (!initialized && !projection && projectionError === null)) {
    return (
      <main className="page">
        <p>Loading…</p>
      </main>
    );
  }

  // The backend refuses to save a plan it won't project, for the same reason
  // in the same words, and that is one thing to tell the user.
  const refusedToo = projectionError !== null && error === projectionError;

  return (
    <div className={`app-shell ${railCollapsed ? "" : "app-shell-labelled"}`}>
      <Rail
        active={destination}
        onNavigate={setDestination}
        onOpenStorage={() => setStorageOpen(true)}
        onOpenReport={() => setReportMenuOpen(true)}
        collapsed={railCollapsed}
        onToggleCollapsed={toggleRailCollapsed}
      />

      <div className="shell-main">
        <header className="topbar">
          <div className="topbar-identity">
            <input
              className="plan-name"
              aria-label="Scenario name"
              value={plan.name}
              onChange={(e) =>
                updatePlan((draft) => {
                  draft.name = e.currentTarget.value;
                })
              }
            />
            {/* Says so for as long as the plan exists, wherever it is
                open — the numbers behind it are invented, and a rename
                would otherwise be enough to lose that (#103). */}
            {plan.sample && (
              <span className="sample-badge" title="Invented data — not your finances">
                Example
              </span>
            )}
            {scenarios.length > 1 && (
              <select
                className="scenario-switcher"
                aria-label="Switch scenario"
                value={plan.id}
                disabled={projecting}
                onChange={(e) => void switchScenario(e.currentTarget.value)}
              >
                {scenarios.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="topbar-spacer" />

          {/* Display option, not navigation — hence a segmented control
              rather than another button in the row. */}
          <fieldset className="segmented">
            <legend className="visually-hidden">Dollar basis</legend>
            <button
              type="button"
              aria-pressed={realDollars}
              onClick={() => setRealDollars(true)}
            >
              Today's $
            </button>
            <button
              type="button"
              aria-pressed={!realDollars}
              onClick={() => setRealDollars(false)}
            >
              Nominal
            </button>
          </fieldset>
        </header>

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          onNavigate={setDestination}
          onOpenReport={() => setReportMenuOpen(true)}
          onOpenStorage={() => setStorageOpen(true)}
        />
        {settings}
        <ReportMenu
          open={reportMenuOpen}
          onClose={() => setReportMenuOpen(false)}
          onOpenReport={() => {
            setReportMenuOpen(false);
            setReportOpen(true);
          }}
        />
        <ReportView open={reportOpen} onClose={() => setReportOpen(false)} />

        {projectionError !== null && (
          <p role="alert" className="banner critical">
            This scenario can't be projected{refusedToo && " or saved"} until this is
            fixed:
            {"\n"}
            {projectionError}
          </p>
        )}
        {error && !refusedToo && (
          <p role="alert" className="banner critical">
            Something went wrong:
            {"\n"}
            {error}
          </p>
        )}

        <AccountEffectsNotice />
        <UnreadableFilesNotice />
        <IgnoredFilesNotice />

        <div className="content">
          {!projection && NEEDS_PROJECTION[destination] && (
            <NoProjection onOpenInputs={() => setDestination("inputs")} />
          )}
          {/* Mounted either way, where those that need a projection show nothing
              of their own without one: what the user had chosen on a screen, such
              as a pinned year, is there again when the figures are. */}
          {destination === "cashflow" ? (
            <CashFlowScreen />
          ) : destination === "growth" ? (
            <GrowthScreen />
          ) : destination === "history" ? (
            <HistoryScreen />
          ) : destination === "inputs" ? (
            <InputsScreen section={inputsSection} onSectionChange={setInputsSection} />
          ) : destination === "refresh" ? (
            <RefreshScreen />
          ) : destination === "whatif" ? (
            <WhatIfScreen />
          ) : destination === "scenarios" ? (
            <ScenariosScreen />
          ) : (
            <PlanScreen
              onOpenCashFlow={() => setDestination("cashflow")}
              onOpenAccounts={() => {
                setDestination("inputs");
                setInputsSection("accounts");
              }}
              onOpenRefresh={() => setDestination("refresh")}
            />
          )}
        </div>
      </div>
    </div>
  );
}
