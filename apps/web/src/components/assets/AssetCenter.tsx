import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  FolderIcon,
  LibraryIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  StarIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { AssetDetails } from "./AssetDetails";
import { AssetDialogs } from "./AssetDialogs";
import type { Asset, AssetCenterProps, AssetDialog, AssetGroup, AssetProject } from "./model";

type View = "list" | "groups" | "project";
type Filter = "all" | "skill" | "mcp" | "favorites" | `group:${string}`;

type GroupEditor = { group: AssetGroup | null };

export function AssetCenter(center: AssetCenterProps) {
  const gt = useGT();
  const [view, setView] = useState<View>(center.initialProjectId ? "project" : "list");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null | undefined>(undefined);
  const [projectId, setProjectId] = useState(
    center.initialProjectId ?? center.projects[0]?.id ?? null,
  );
  const [groupEditor, setGroupEditor] = useState<GroupEditor | null>(null);
  const [binding, setBinding] = useState(false);
  const [dialog, setDialog] = useState<AssetDialog | null>(null);
  const project =
    projectId === null
      ? (center.projects[0] ?? null)
      : (center.projects.find((item) => item.id === projectId) ?? null);
  const groupName = filter.startsWith("group:") ? filter.slice(6) : null;
  const visible = center.assets.filter((asset) => {
    const inFilter =
      filter === "all" ||
      filter === asset.kind ||
      (filter === "favorites" && asset.favorite) ||
      (groupName !== null &&
        center.groups.some((group) => group.name === groupName && group.items.includes(asset.id)));
    return (
      inFilter &&
      [asset.name, asset.description, asset.status, asset.kind, ...asset.providers]
        .join(" ")
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase())
    );
  });
  const selected =
    selectedId === undefined
      ? view === "list"
        ? (visible[0] ?? null)
        : null
      : (visible.find((asset) => asset.id === selectedId) ?? null);
  const filterLabel =
    groupName ??
    (filter === "skill"
      ? gt`Skills`
      : filter === "mcp"
        ? "MCP"
        : filter === "favorites"
          ? gt`Favorites`
          : gt`All assets`);
  const title =
    view === "groups" ? gt`Groups` : view === "project" ? gt`Project assets` : filterLabel;
  const enabled = (asset: Asset) => project?.enabled.includes(asset.id) ?? false;

  function selectFilter(value: Filter) {
    setFilter(value);
  }

  return (
    <div className="@container/assets flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <LibraryIcon className="size-4 text-muted-foreground" />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">
          <T>Asset center</T>
        </h1>
        <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
          {center.environmentPicker}
          <Button
            size="sm"
            onClick={() => setDialog({ kind: "add" })}
            disabled={!center.canManage || center.pending}
          >
            <PlusIcon />
            <T>Add asset</T>
          </Button>
        </div>
      </WorkspacePageHeader>
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <aside className="w-52 shrink-0 overflow-y-auto border-r bg-muted/30 px-3 py-5 @max-[990px]/assets:hidden">
          <div className="px-2 pb-2 text-xs font-semibold text-muted-foreground">
            <T>Library</T>
          </div>
          <nav aria-label={gt`Asset filters`} className="space-y-0.5">
            <FilterRow
              label={gt`All assets`}
              icon={<LibraryIcon />}
              count={center.assets.length}
              active={filter === "all"}
              onClick={() => selectFilter("all")}
            />
            <FilterRow
              label={gt`Skills`}
              icon={<BookOpenIcon />}
              count={center.assets.filter((a) => a.kind === "skill").length}
              active={filter === "skill"}
              onClick={() => selectFilter("skill")}
            />
            <FilterRow
              label="MCP"
              icon={<PlugIcon />}
              count={center.assets.filter((a) => a.kind === "mcp").length}
              active={filter === "mcp"}
              onClick={() => selectFilter("mcp")}
            />
            <div className="mx-2 my-3 border-t" />
            <FilterRow
              label={gt`Favorites`}
              icon={<StarIcon />}
              count={center.assets.filter((a) => a.favorite).length}
              active={filter === "favorites"}
              onClick={() => selectFilter("favorites")}
            />
            <div className="flex items-center justify-between px-2 pt-5 pb-1 text-xs font-semibold text-muted-foreground">
              <T>Groups</T>
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`New group`}
                disabled={!center.canManage}
                onClick={() => setGroupEditor({ group: null })}
              >
                <PlusIcon />
              </Button>
            </div>
            {center.groups.map((group) => (
              <FilterRow
                key={group.name}
                label={group.name}
                icon={<FolderIcon />}
                count={group.items.length}
                active={groupName === group.name}
                onClick={() => selectFilter(`group:${group.name}`)}
              />
            ))}
          </nav>
        </aside>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="shrink-0 px-7 pt-6 @max-[990px]/assets:px-5 @max-[670px]/assets:px-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-baseline gap-2">
                <h2 className="truncate text-base font-semibold">{title}</h2>
                <span className="text-xs text-muted-foreground">{visible.length}</span>
              </div>
              <div className="flex items-center gap-2">
                {view === "groups" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!center.canManage}
                    onClick={() => setGroupEditor({ group: null })}
                  >
                    <PlusIcon />
                    <T>New group</T>
                  </Button>
                )}
                {view === "list" && groupName && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!center.canManage}
                    onClick={() =>
                      setGroupEditor({
                        group: center.groups.find((g) => g.name === groupName) ?? null,
                      })
                    }
                  >
                    <Settings2Icon />
                    <T>Manage group</T>
                  </Button>
                )}
                {view === "project" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!project || !center.canManage}
                    onClick={() => setBinding(true)}
                  >
                    <Settings2Icon />
                    <T>Manage bindings</T>
                  </Button>
                )}
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <div
                className="flex rounded-lg bg-muted p-0.5"
                role="group"
                aria-label={gt`Asset view`}
              >
                {(
                  [
                    ["list", gt`List`],
                    ["groups", gt`Groups`],
                    ["project", gt`Project`],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={view === value}
                    onClick={() => {
                      if (value !== view) {
                        setSelectedId(null);
                        setView(value);
                      }
                    }}
                    className={cn(
                      "rounded-md px-3 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      view === value
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {view === "project" && (
                <Select
                  value={project?.id ?? ""}
                  onValueChange={(value) => {
                    const match = center.projects.find((p) => p.id === value);
                    if (match) setProjectId(match.id);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Select project`}>
                    <SelectValue placeholder={gt`Select project`}>{project?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {center.projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
            </div>
            <div className="flex items-center gap-2 py-4">
              <div className="hidden w-36 shrink-0 @max-[990px]/assets:block">
                <Select
                  value={filter}
                  onValueChange={(value) => {
                    if (value !== null) selectFilter(value as Filter);
                  }}
                >
                  <SelectTrigger aria-label={gt`Asset filters`}>
                    <SelectValue>{filterLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="all">
                      <T>All assets</T>
                    </SelectItem>
                    <SelectItem value="skill">
                      <T>Skills</T>
                    </SelectItem>
                    <SelectItem value="mcp">MCP</SelectItem>
                    <SelectItem value="favorites">
                      <T>Favorites</T>
                    </SelectItem>
                    {center.groups.map((group) => (
                      <SelectItem key={group.name} value={`group:${group.name}`}>
                        {group.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="min-w-0 max-w-80 flex-1">
                <Input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={gt`Search assets`}
                  aria-label={gt`Search assets`}
                />
              </div>
            </div>
          </div>
          {center.error && (
            <div
              role="alert"
              className="mx-5 mb-3 flex items-center gap-2 text-sm text-destructive"
            >
              <span className="min-w-0 flex-1">{center.error}</span>
              <Button size="sm" variant="outline" onClick={center.refresh}>
                <T>Retry</T>
              </Button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto px-7 pb-6 @max-[990px]/assets:px-5 @max-[670px]/assets:px-4">
            {center.loading ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                <T>Loading assets…</T>
              </div>
            ) : visible.length === 0 &&
              (view !== "groups" || center.groups.length === 0 || query !== "") ? (
              <div className="flex min-h-60 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
                <SearchIcon className="size-5" />
                <strong className="text-foreground">
                  <T>No assets found</T>
                </strong>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setFilter("all");
                    setQuery("");
                  }}
                >
                  <T>View all assets</T>
                </Button>
              </div>
            ) : view === "groups" ? (
              <>
                {center.groups.map((group) => {
                  const items = visible.filter((asset) => group.items.includes(asset.id));
                  if (!items.length && (query || (groupName && groupName !== group.name)))
                    return null;
                  return (
                    <section key={group.name} className="mb-5">
                      <SectionHeader
                        title={group.name}
                        count={items.length}
                        action={
                          <Button
                            variant="ghost-muted"
                            size="compact"
                            onClick={() => setGroupEditor({ group })}
                            disabled={!center.canManage}
                          >
                            <T>Manage group</T>
                          </Button>
                        }
                      />
                      {items.length ? (
                        items.map((asset) => (
                          <AssetRow
                            key={asset.id}
                            asset={asset}
                            selected={selected?.id === asset.id}
                            center={center}
                            onSelect={() => setSelectedId(asset.id)}
                          />
                        ))
                      ) : (
                        <p className="px-3 py-4 text-xs text-muted-foreground">
                          <T>No assets</T>
                        </p>
                      )}
                    </section>
                  );
                })}
                {visible.some(
                  (asset) => !center.groups.some((group) => group.items.includes(asset.id)),
                ) && (
                  <section>
                    <SectionHeader
                      title={gt`Ungrouped`}
                      count={
                        visible.filter(
                          (asset) => !center.groups.some((group) => group.items.includes(asset.id)),
                        ).length
                      }
                    />
                    {visible
                      .filter(
                        (asset) => !center.groups.some((group) => group.items.includes(asset.id)),
                      )
                      .map((asset) => (
                        <AssetRow
                          key={asset.id}
                          asset={asset}
                          selected={selected?.id === asset.id}
                          center={center}
                          onSelect={() => setSelectedId(asset.id)}
                        />
                      ))}
                  </section>
                )}
              </>
            ) : view === "project" ? (
              project ? (
                <>
                  {(
                    [
                      [gt`Enabled in this project`, visible.filter(enabled)],
                      [gt`Other assets`, visible.filter((asset) => !enabled(asset))],
                    ] as const
                  ).map(
                    ([label, items]) =>
                      items.length > 0 && (
                        <section key={label} className="mb-5">
                          <SectionHeader title={label} count={items.length} />
                          {items.map((asset) => (
                            <AssetRow
                              key={asset.id}
                              asset={asset}
                              selected={selected?.id === asset.id}
                              center={center}
                              project={project}
                              onSelect={() => setSelectedId(asset.id)}
                            />
                          ))}
                        </section>
                      ),
                  )}
                </>
              ) : (
                <div className="py-10 text-center text-sm text-muted-foreground">
                  <T>No projects available</T>
                </div>
              )
            ) : (
              <>
                <div className="flex justify-between border-b px-3 py-2 text-xs text-muted-foreground">
                  <span>
                    <T>Name</T>
                  </span>
                  <span className="pr-10">
                    <T>Status</T>
                  </span>
                </div>
                {visible.map((asset) => (
                  <AssetRow
                    key={asset.id}
                    asset={asset}
                    selected={selected?.id === asset.id}
                    center={center}
                    onSelect={() => setSelectedId(asset.id)}
                  />
                ))}
              </>
            )}
          </div>
        </main>
        {selected && (
          <aside
            className={cn(
              "min-h-0 w-[340px] shrink-0 overflow-hidden border-l bg-background @max-[990px]/assets:w-80 @max-[670px]/assets:absolute @max-[670px]/assets:inset-0 @max-[670px]/assets:z-10 @max-[670px]/assets:w-full",
              selectedId === undefined && "@max-[670px]/assets:hidden",
              view !== "list" && "absolute inset-y-0 right-0 z-10 shadow-xl",
            )}
          >
            <AssetDetails
              key={selected.id}
              center={center}
              asset={selected}
              close={() => setSelectedId(null)}
              open={setDialog}
              showProject={(id) => {
                if (id) setProjectId(id);
                setView("project");
                setSelectedId(null);
              }}
              showGroups={() => {
                setView("groups");
                setSelectedId(null);
              }}
            />
          </aside>
        )}
      </div>
      {groupEditor && (
        <GroupDialog
          key={groupEditor.group?.name ?? "new"}
          center={center}
          group={groupEditor.group}
          close={() => setGroupEditor(null)}
          onDeleted={() => {
            setFilter("all");
            setGroupEditor(null);
          }}
        />
      )}
      {binding && project && (
        <BindingDialog
          key={project.id}
          center={center}
          project={project}
          close={() => setBinding(false)}
        />
      )}
      <AssetDialogs
        center={center}
        dialog={dialog}
        close={() => setDialog(null)}
        select={(kind, name) => {
          setSelectedId(`${kind}:${kind === "skill" ? name.toLowerCase() : name}`);
          setFilter("all");
          setQuery("");
          setView("list");
        }}
      />
    </div>
  );
}

function FilterRow({
  label,
  icon,
  count,
  active,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      className={cn(
        "flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_svg]:size-4",
        active
          ? "bg-primary/10 font-semibold text-primary"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span>{count}</span>
    </button>
  );
}

function SectionHeader({
  title,
  count,
  action,
}: {
  title: string;
  count: number;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-10 items-center gap-2 border-b text-xs">
      <h3 className="font-semibold">{title}</h3>
      <span className="text-muted-foreground">{count}</span>
      <div className="ml-auto">{action}</div>
    </div>
  );
}

function AssetRow({
  asset,
  selected,
  center,
  project,
  onSelect,
}: {
  asset: Asset;
  selected: boolean;
  center: AssetCenterProps;
  project?: AssetProject;
  onSelect: () => void;
}) {
  const gt = useGT();
  const isEnabled = project?.enabled.includes(asset.id) ?? false;
  const sourceGroups = project
    ? center.groups.filter(
        (group) => project.groups.includes(group.name) && group.items.includes(asset.id),
      )
    : [];
  const overridden = project?.overridden.includes(asset.id) ?? false;
  const canToggle = asset.kind === "skill" ? !asset.skill || asset.skill.installed : asset.managed;
  return (
    <div
      className={cn(
        "flex min-h-17 items-center gap-2 border-b",
        selected && "rounded-md border-transparent bg-primary/10",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        className="flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-md px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/8 text-primary">
          {asset.kind === "skill" ? (
            <BookOpenIcon className="size-4" />
          ) : (
            <PlugIcon className="size-4" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <strong className="truncate text-sm font-semibold">{asset.name}</strong>
            <span className="rounded border px-1 text-xs text-muted-foreground">
              {asset.kind === "skill" ? gt`Skill` : "MCP"}
            </span>
          </span>
          {project ? (
            <Status asset={asset} />
          ) : (
            <span className="block truncate text-xs text-muted-foreground">
              {asset.description || asset.path || asset.status}
            </span>
          )}
        </span>
      </button>
      {project ? (
        <div className="flex shrink-0 items-center gap-2 pr-2">
          <span className="max-w-32 truncate text-xs text-muted-foreground @max-[670px]/assets:max-w-20">
            {overridden
              ? gt`Manual`
              : sourceGroups.length
                ? sourceGroups.map((g) => g.name).join(", ")
                : isEnabled
                  ? gt`Inherited`
                  : gt`Not added`}
          </span>
          {overridden && (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Restore inherited setting`}
              title={gt`Restore inherited setting`}
              disabled={!center.canManage || center.pending}
              onClick={() => void center.toggle(asset, project, null)}
            >
              <span aria-hidden>↶</span>
            </Button>
          )}
          <Switch
            size="sm"
            checked={isEnabled}
            aria-label={gt`Enable ${{ name: asset.name }} in project`}
            disabled={!canToggle || !center.canManage || center.pending}
            onCheckedChange={(value) => void center.toggle(asset, project, value)}
          />
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-2 pr-2">
          <Status asset={asset} />
          {(asset.managed || asset.kind !== "mcp") && (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={
                asset.favorite
                  ? gt`Remove ${{ name: asset.name }} from favorites`
                  : gt`Add ${{ name: asset.name }} to favorites`
              }
              disabled={!center.canManage || center.pending}
              onClick={() => void center.favorite(asset)}
            >
              <StarIcon className={asset.favorite ? "fill-primary text-primary" : undefined} />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function Status({ asset }: { asset: Asset }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap text-xs",
        asset.tone === "success"
          ? "text-success-foreground"
          : asset.tone === "warning"
            ? "text-warning-foreground"
            : "text-muted-foreground",
      )}
    >
      <span className="size-1.5 rounded-full bg-current" />
      {asset.status}
    </span>
  );
}

function GroupDialog({
  center,
  group,
  close,
  onDeleted,
}: {
  center: AssetCenterProps;
  group: AssetGroup | null;
  close: () => void;
  onDeleted: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(group?.name ?? "");
  const [revision] = useState(center.revision);
  const [items, setItems] = useState<readonly string[]>(group?.items ?? []);
  const [deleting, setDeleting] = useState(false);
  const eligible = center.assets.filter((asset) =>
    asset.kind === "skill" ? !asset.skill || asset.skill.installed : asset.managed,
  );
  const duplicate = center.groups.some(
    (item) => item.name === name.trim() && item.name !== group?.name,
  );
  async function save() {
    if (!name.trim() || duplicate) return;
    if (await center.saveGroup(revision, { name: name.trim(), items })) close();
  }
  async function remove() {
    if (group && (await center.saveGroup(revision, group, true))) onDeleted();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{group ? <T>Manage group</T> : <T>New group</T>}</DialogTitle>
          <DialogDescription>
            <T>Choose assets for this group.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="block space-y-2 text-sm font-medium">
            <span>
              <T>Group name</T>
            </span>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              disabled={!!group}
            />
          </label>
          {duplicate && (
            <p role="alert" className="text-sm text-destructive">
              <T>A group with this name already exists.</T>
            </p>
          )}
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">
              <T>Assets</T>
            </h3>
            {eligible.length === 0 && (
              <p className="text-sm text-muted-foreground">
                <T>No available assets</T>
              </p>
            )}
            {eligible.map((asset) => (
              <label
                key={asset.id}
                className="flex min-h-11 items-center gap-3 border-b py-2 text-sm"
              >
                <Checkbox
                  checked={items.includes(asset.id)}
                  onCheckedChange={(checked) =>
                    setItems(checked ? [...items, asset.id] : items.filter((id) => id !== asset.id))
                  }
                />
                <span className="min-w-0 flex-1 truncate">{asset.name}</span>
                <span className="text-xs text-muted-foreground">
                  {asset.kind === "skill" ? gt`Skill` : "MCP"}
                </span>
              </label>
            ))}
          </div>
          {group && deleting && (
            <p className="rounded-md bg-muted p-3 text-sm text-muted-foreground">
              <T>
                Delete this group? Assets will remain available. Unbinding does not disable tools.
              </T>
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {group && (
            <Button
              variant="destructive-outline"
              onClick={() => (deleting ? void remove() : setDeleting(true))}
              disabled={center.pending}
            >
              {deleting ? <T>Confirm delete</T> : <T>Delete group</T>}
            </Button>
          )}
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            onClick={() => void save()}
            disabled={!name.trim() || duplicate || center.pending}
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BindingDialog({
  center,
  project,
  close,
}: {
  center: AssetCenterProps;
  project: AssetProject;
  close: () => void;
}) {
  const [groups, setGroups] = useState<readonly string[]>(project.groups);
  const [revision] = useState(center.revision);
  const added = center.groups.filter(
    (group) => groups.includes(group.name) && !project.groups.includes(group.name),
  );
  const enable = center.assets.filter(
    (asset) =>
      !asset.discovered &&
      asset.skill?.installed !== false &&
      !project.overridden.includes(asset.id) &&
      !project.enabled.includes(asset.id) &&
      added.some((group) => group.items.includes(asset.id)),
  );
  async function apply() {
    if (
      await center.bind(
        revision,
        project,
        groups,
        enable.map((asset) => asset.id),
      )
    )
      close();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Manage bindings</T>
          </DialogTitle>
          <DialogDescription>{project.name}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">
              <T>Groups</T>
            </h3>
            {center.groups.length === 0 && (
              <p className="text-sm text-muted-foreground">
                <T>No groups yet</T>
              </p>
            )}
            {center.groups.map((group) => (
              <label
                key={group.name}
                className="flex min-h-11 items-center gap-3 border-b py-2 text-sm"
              >
                <Checkbox
                  checked={groups.includes(group.name)}
                  onCheckedChange={(checked) =>
                    setGroups(
                      checked
                        ? [...groups, group.name]
                        : groups.filter((name) => name !== group.name),
                    )
                  }
                />
                <FolderIcon className="size-4 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="text-xs text-muted-foreground">{group.items.length}</span>
              </label>
            ))}
          </div>
          <div className="rounded-md bg-muted p-3 text-sm">
            <strong>
              <T>Assets to enable</T>
            </strong>
            <p className="mt-1 text-muted-foreground">
              {enable.length ? (
                enable
                  .map((asset) => `${asset.name} (${asset.kind === "mcp" ? "MCP" : "Skill"})`)
                  .join(", ")
              ) : (
                <T>None</T>
              )}
            </p>
          </div>
          <p className="text-sm text-muted-foreground">
            <T>
              Only the tools listed above from newly selected groups will be enabled. Existing
              overrides are preserved. Editing or removing a group does not change project settings.
            </T>
          </p>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button onClick={() => void apply()} disabled={center.pending}>
            <T>Apply</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
