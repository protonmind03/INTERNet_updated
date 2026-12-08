import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { BrandIcon, PortalHeader, Wordmark, type Role } from "../brand";
import { BRAND } from "../brand/geometry";
import { ROLE_CHROME_DARK } from "../brand/tokens";
import Icon, { type IconName } from "./Icon";
import RoleDock, { type DockGroup, type DockItem } from "./RoleDock";
import { currentEntry, type NavEntry } from "../lib/navMatch";
import { useMediaQuery } from "../lib/useMediaQuery";
import { SideMenuOpen } from "./sideMenuState";
import SystemNoticeBanner from "./SystemNoticeBanner";
import ViewAsBanner from "./ViewAsBanner";
import ReportProblem from "./ReportProblem";
import WhatsNewBanner from "./WhatsNewBanner";
import { useScrollPane } from "../lib/useScrollPane";

/*
|--------------------------------------------------------------------------
| ONE SHELL FOR THE THREE PORTALS (PSU redesign, Sections 7, 8, 10, 11)
|--------------------------------------------------------------------------
|
|   under 768 px     the role's flat header (page title, one context line,
|                    the bell) and the dock of four plus More
|   768 to 1279 px   a side menu in the role's colour, collapsed to a rail
|                    of icons; the toggle opens it with its labels
|   1280 px and up   the side menu whole
|
| Each layout (layouts/*Layout.tsx) gives its own menu: the trainee's
| sections, the supervisor's exclusive accordion with the company chip, the
| coordinator's text-first groups with search. The page itself scrolls
| (the window), so the dock and the header follow it.
|
| rail="hover" (the trainee, change1108): from 768 px the menu is always a
| rail of icons, and opens over the page, narrower (208 px), while the
| pointer rests on it or a link in it has the keyboard's focus; it closes
| when the pointer leaves, on Escape and after a link is followed. The page
| never moves. On a touch screen, which cannot hover, the rail's button
| opens it. The profile stays a round badge even while the menu is open,
| with a tooltip naming it; Sign out sits beside it while the menu is open.
|
*/

export type SideLeaf = { label: string; path: string; count?: number; /** Pages below other addresses that are this entry's. */ also?: string[] };
export type SideItem = {
  label: string;
  /** Where the item itself goes. A group with children and no path only opens. */
  path?: string;
  icon: IconName;
  count?: number;
  /** One quiet line under the label (the coordinator's text-first groups). */
  detail?: string;
  /** Collapsible children; only one group is open at a time. */
  children?: SideLeaf[];
  /** A small heading before this item. */
  section?: string;
  /** Other addresses that count as this item. */
  also?: string[];
};

/** Every entry of the menu, keyed "Group" for a group's own page and "Group>path" for its children (lib/navMatch.ts). */
function entriesOf(items: SideItem[]): NavEntry[] {
  return items.flatMap((item) => [
    ...(item.path ? [{ key: item.label, path: item.path, also: item.also }] : item.also ? [{ key: item.label, path: "\u0000", also: item.also }] : []),
    ...(item.children ?? []).map((child) => ({ key: `${item.label}>${child.path}`, path: child.path, also: child.also })),
  ]);
}

function SideMenu({
  light = false,
  items,
  top,
  account,
  collapsed,
  onToggle,
  canToggle,
  textFirst,
  hover = false,
}: {
  /** The rail that opens over the page (rail="hover"). */
  hover?: boolean;
  /** Phase 1.7: a light side menu (the administrator's): navy words and marks. */
  light?: boolean;
  /** Words only while the menu is open (the coordinator's); icons only on the rail. */
  textFirst: boolean;
  items: SideItem[];
  top?: ReactNode;
  account: { initials: string; name: string; detail: string; profilePath: string; onSignOut: () => void; /** The role switcher, for a person who holds more than one role. */ extra?: (tone: "dark" | "light") => ReactNode };
  collapsed: boolean;
  onToggle: () => void;
  canToggle: boolean;
}) {
  const { pathname, search } = useLocation();
  const pane = useScrollPane<HTMLElement>();
  // One entry is current, and only its group opens (lib/navMatch.ts).
  const active = currentEntry(entriesOf(items), pathname, search);
  const activeGroup = active?.split(">")[0] ?? null;
  const current = items.find((item) => item.children && item.label === activeGroup)?.label ?? null;
  const [open, setOpen] = useState<string | null>(current);
  const [seen, setSeen] = useState(`${pathname}${search}`);
  if (seen !== `${pathname}${search}`) {
    setSeen(`${pathname}${search}`);
    if (current) setOpen(current);
  }

  return (
    <aside className="role-side print:hidden" data-collapsed={collapsed || undefined} data-hover={hover || undefined} data-light={light || undefined} aria-label="Side menu">
      <div className="role-side-brand">
        {(!collapsed || hover) && (
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            <BrandIcon size={30} tile={light ? "#0C1731" : BRAND.amber} fg={light ? BRAND.white : BRAND.navy} />
            {!collapsed && <Wordmark height={14} tone={light ? "onLight" : "onDark"} />}
          </span>
        )}
        {canToggle && (
          <button type="button" className="role-side-toggle role-side-rail-toggle" onClick={onToggle} aria-expanded={!collapsed} aria-label={collapsed ? "Open the menu" : "Close the menu to icons"}>
            <Icon name={collapsed ? "chevrons-right" : "chevrons-left"} size={20} />
          </button>
        )}
      </div>
      {top && <div className="role-side-top">{top}</div>}
      <nav ref={pane} aria-label="Main" className="role-side-nav inb-scroll-pane">
        {items.map((item) => {
          const on = activeGroup === item.label;
          const expanded = Boolean(item.children) && open === item.label;
          const label = (
            <>
              {(!textFirst || collapsed) && <Icon name={item.icon} size={20} className="shrink-0" />}
              <span className="role-side-text min-w-0 flex-1">
                <span className="block truncate">{item.label}</span>
                {item.detail && <span className="role-side-detail truncate">{item.detail}</span>}
              </span>
              {item.count ? (
                <span className="role-side-count" aria-label={`${item.count} waiting`}>
                  {item.count > 99 ? "99+" : item.count}
                </span>
              ) : null}
            </>
          );
          return (
            <div key={item.label} className="role-side-group">
              {item.section && !collapsed && <p className="eyebrow role-side-section mb-1.5 mt-4 px-3">{item.section}</p>}
              {item.children && !collapsed ? (
                <>
                  {item.path ? (
                    // A group that is also a page (the supervisor's Review): the name goes there, the chevron opens it.
                    <div className="flex items-center">
                      <Link to={item.path} className="role-side-link min-w-0 flex-1" aria-current={active === item.label ? "page" : undefined}>
                        {label}
                      </Link>
                      <button
                        type="button"
                        className="role-side-toggle"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? "Close" : "Open"} ${item.label}`}
                        onClick={() => setOpen(expanded ? null : item.label)}
                      >
                        <Icon name="chevron-down" size={16} className={`shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="role-side-head"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : item.label)}
                      data-on={on || undefined}
                    >
                      {label}
                      <Icon name="chevron-down" size={16} className={`role-side-chevron shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} />
                    </button>
                  )}
                  {expanded && (
                    <ul className="role-side-sub">
                      {item.children.map((child) => {
                        const childOn = active === `${item.label}>${child.path}`;
                        return (
                          <li key={child.path}>
                            <Link to={child.path} className="role-side-link" aria-current={childOn ? "page" : undefined}>
                              <span className="min-w-0 flex-1 truncate">{child.label}</span>
                              {child.count ? <span className="role-side-count">{child.count}</span> : null}
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              ) : (
                <Link
                  to={item.path ?? item.children?.[0]?.path ?? "/"}
                  className="role-side-link"
                  aria-current={on ? "page" : undefined}
                  aria-label={collapsed ? item.label : undefined}
                >
                  {label}
                </Link>
              )}
            </div>
          );
        })}
      </nav>
      {account.extra && !collapsed && !hover && <div className="px-3 pb-2">{account.extra(light ? "light" : "dark")}</div>}
      <div className="role-side-foot">
        {/* The profile is reached from the account; it is current when no menu entry is. */}
        <Link
          to={account.profilePath}
          className="role-side-account flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl"
          aria-current={!active && (pathname === account.profilePath || pathname.startsWith(`${account.profilePath}/`)) ? "page" : undefined}
          aria-label={collapsed || hover ? `Profile, ${account.name}` : undefined}
        >
          <span className="role-side-avatar css-label" aria-hidden="true" data-short={account.initials} />
          {hover && (
            <span className="role-side-tip" aria-hidden="true">
              <b>Profile</b>
              <span>{account.name}</span>
            </span>
          )}
          {!collapsed && !hover && (
            <span className="min-w-0">
              <span className="block truncate text-sm font-bold">{account.name}</span>
              <span className="block truncate text-xs opacity-80">{account.detail}</span>
            </span>
          )}
        </Link>
        {!collapsed && (
          <button type="button" onClick={account.onSignOut} className={`role-side-toggle ${hover ? "ml-auto" : ""}`} aria-label="Sign out" title="Sign out">
            <Icon name="logout" size={19} />
          </button>
        )}
      </div>
    </aside>
  );
}

export default function RoleShell({
  role,
  title,
  context,
  headerRight,
  side,
  sideTop,
  dock,
  more,
  moreSearch,
  account,
  children,
  phoneHeader = true,
  textFirst = false,
  titleIsHeading = true,
  rail = "toggle",
}: {
  /** "hover": the menu is a rail that opens over the page while pointed at (the trainee's). */
  rail?: "toggle" | "hover";
  /** False when the page draws its own level-1 heading, so the page has exactly one. */
  titleIsHeading?: boolean;
  /** The side menu as words, with no icon tiles, when open. */
  textFirst?: boolean;
  role: Role;
  title: string;
  /** The one line under the title. */
  context?: ReactNode;
  /** The bell, and anything else at the right of the header. */
  headerRight?: ReactNode;
  side: SideItem[];
  /** Above the side menu's list: the supervisor's company chip, the coordinator's search. */
  sideTop?: ReactNode;
  dock: DockItem[];
  more: DockGroup[];
  moreSearch?: (close: () => void) => ReactNode;
  account: { initials: string; name: string; detail: string; profilePath: string; onSignOut: () => void; /** The role switcher, for a person who holds more than one role. */ extra?: (tone: "dark" | "light") => ReactNode };
  children: ReactNode;
  /** False on a page that draws its own phone header. */
  phoneHeader?: boolean;
}) {
  const wide = useMediaQuery("(min-width: 1280px)");
  const tablet = useMediaQuery("(min-width: 768px)");
  // A rail on tablets, whole on computers; the toggle changes it until the width class changes.
  const [collapsed, setCollapsed] = useState(!wide);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setCollapsed(!wide));
    return () => cancelAnimationFrame(frame);
  }, [wide]);
  const hoverRail = useHoverRail();
  const isHover = rail === "hover";

  return (
    <div className="flex min-h-[calc(100dvh-var(--inb-top-inset))] bg-(--role-surface) print:block print:bg-white">
      {tablet && !isHover && <SideMenu light={!ROLE_CHROME_DARK[role]} items={side} top={sideTop} account={account} collapsed={collapsed} onToggle={() => setCollapsed((value) => !value)} canToggle textFirst={textFirst} />}
      {tablet && isHover && (
        <div className="role-side-slot print:hidden" {...hoverRail.bind}>
          <SideMenu light={!ROLE_CHROME_DARK[role]} items={side} top={sideTop} account={account} collapsed={!hoverRail.open} onToggle={hoverRail.toggle} canToggle textFirst={textFirst} hover />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {phoneHeader && (
          <div className="role-phone-only print:hidden">
            <PortalHeader role={role} pageTitle={title} context={context} right={headerRight} titleIsHeading={titleIsHeading} />
          </div>
        )}
        <header className="role-topbar print:hidden">
          <div className="min-w-0 flex-1">
            {titleIsHeading ? <h1 className="role-topbar-title truncate">{title}</h1> : <p className="role-topbar-title truncate">{title}</p>}
            {context && <p className="role-topbar-context truncate">{context}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-2">{headerRight}</div>
        </header>
        {/* Phase 1.7: the maintenance notice, in every portal. */}
        <SystemNoticeBanner />
        <WhatsNewBanner />
        <ViewAsBanner />
        <main className="app-canvas flex-1 print:bg-white">
          <SideMenuOpen.Provider value={tablet && !isHover && !collapsed}>{children}</SideMenuOpen.Provider>
        </main>
        <footer className="border-t border-slate-200/70 px-4 py-2 text-right print:hidden">
          <ReportProblem role={role} />
        </footer>
      </div>
      <RoleDock items={dock} groups={more} account={account} search={moreSearch} scroller={null} />
    </div>
  );
}

/**
 * The hover rail's open state: opens a moment after the pointer arrives
 * (so passing over it on the way elsewhere does nothing), closes a moment
 * after it leaves, follows the keyboard's focus, and closes on Escape and
 * whenever the address changes.
 */
function useHoverRail() {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const { pathname, search } = useLocation();
  const [seen, setSeen] = useState(`${pathname}${search}`);
  if (seen !== `${pathname}${search}`) {
    setSeen(`${pathname}${search}`);
    setOpen(false);
  }
  const later = (next: boolean, wait: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), wait);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return {
    open,
    toggle: () => {
      window.clearTimeout(timer.current);
      setOpen((value) => !value);
    },
    bind: {
      onPointerEnter: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "mouse") later(true, 90);
      },
      onPointerLeave: (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "mouse") later(false, 180);
      },
      onFocus: (event: FocusEvent<HTMLDivElement>) => {
        if ((event.target as HTMLElement).matches?.(":focus-visible")) later(true, 0);
      },
      onBlur: (event: FocusEvent<HTMLDivElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) later(false, 0);
      },
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape") {
          window.clearTimeout(timer.current);
          setOpen(false);
        }
      },
    },
  };
}
