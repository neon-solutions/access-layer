import { useMutation, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  type LinkProps,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import {
  ArrowLeftRightIcon,
  BotIcon,
  ChevronsUpDownIcon,
  CircleCheckBigIcon,
  HouseIcon,
  KeyRoundIcon,
  LogOutIcon,
  MenuIcon,
  ScrollTextIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { NewOrganization } from "@/components/new-organization.tsx";
import { Logo } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { callAuth } from "@/lib/api.ts";
import { meQuery, overviewQuery } from "@/lib/queries.ts";
import { requireUser } from "@/lib/session.ts";

interface Entry {
  readonly to: NonNullable<LinkProps["to"]>;
  readonly label: string;
  readonly icon: typeof HouseIcon;
  readonly admin?: boolean;
}

const ENTRIES: ReadonlyArray<Entry> = [
  { to: "/", label: "Overview", icon: HouseIcon },
  { to: "/secrets", label: "Secrets", icon: KeyRoundIcon },
  { to: "/servers", label: "MCP servers", icon: ArrowLeftRightIcon },
  { to: "/agents", label: "Agents", icon: BotIcon },
  { to: "/approvals", label: "Approvals", icon: CircleCheckBigIcon, admin: true },
  { to: "/audit", label: "Audit log", icon: ScrollTextIcon, admin: true },
  { to: "/team", label: "Team", icon: UsersIcon },
];

/** How many answers agents wait for. Members cannot give one. */
const useWaiting = () => {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: overview } = useQuery(overviewQuery);
  if (!overview || me.organization?.role === "member") return 0;
  return overview.pendingApprovals + overview.pendingRequests;
};

const Waiting = ({ count }: { readonly count: number }) => (
  <span className="rounded-full bg-amber-500 px-1.5 text-xs leading-5 font-medium text-black tabular-nums">
    {count}
    <span className="sr-only"> waiting</span>
  </span>
);

const Navigation = () => {
  const { data: me } = useSuspenseQuery(meQuery);
  const waiting = useWaiting();
  const isAdmin = me.organization?.role !== "member";
  const signOut = useMutation({
    mutationFn: () => callAuth("/sign-out"),
    onSuccess: () => window.location.assign("/sign-in"),
  });
  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto overscroll-contain p-3">
      <div className="flex items-center gap-2.5 px-2 pt-2">
        <Logo className="size-6 shrink-0" />
        <span className="truncate text-sm font-medium">{me.organization?.name}</span>
      </div>
      <nav className="flex-1 space-y-0.5" aria-label="Main">
        {ENTRIES.filter(({ admin }) => isAdmin || !admin).map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: to === "/" }}
            className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-muted-foreground max-md:py-2.5 hover:bg-accent hover:text-foreground"
            activeProps={{ className: "bg-accent font-medium !text-foreground" }}
          >
            <Icon className="size-4" aria-hidden="true" />
            <span className="flex-1">{label}</span>
            {to === "/approvals" && waiting > 0 ? <Waiting count={waiting} /> : null}
          </Link>
        ))}
      </nav>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button variant="ghost" className="h-auto justify-start px-2 py-1.5" />}
        >
          <span className="min-w-0 flex-1 text-left">
            <span className="block truncate">{me.name}</span>
            <span className="block truncate text-xs font-normal text-muted-foreground">
              {me.email}
            </span>
          </span>
          <ChevronsUpDownIcon className="text-muted-foreground" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top">
          <DropdownMenuItem render={<Link to="/account" />}>
            <UserIcon /> Your account
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => signOut.mutate()}>
            <LogOutIcon /> Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
};

const App = () => {
  const { data: me } = useSuspenseQuery(meQuery);
  const waiting = useWaiting();
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = useRouterState({ select: ({ location }) => location.pathname });
  useEffect(() => setMenuOpen(false), [pathname]);
  if (!me.organization) return <NewOrganization email={me.email} />;
  return (
    <div className="min-h-dvh md:pl-56">
      <aside className="fixed inset-y-0 left-0 hidden w-56 border-r md:block">
        <Navigation />
      </aside>
      <div className="sticky top-0 z-40 flex items-center gap-2 border-b bg-background p-2 md:hidden">
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger render={<Button variant="ghost" size="icon" aria-label="Menu" />}>
            <MenuIcon />
          </SheetTrigger>
          <SheetContent side="left" className="w-64 p-0" showCloseButton={false}>
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <Navigation />
          </SheetContent>
        </Sheet>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{me.organization.name}</span>
        {waiting > 0 ? (
          <Button variant="ghost" nativeButton={false} render={<Link to="/approvals" />}>
            Approvals <Waiting count={waiting} />
          </Button>
        ) : null}
      </div>
      <Outlet />
    </div>
  );
};

export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => ({
    me: await requireUser(context.queryClient, location.href),
  }),
  component: App,
});
