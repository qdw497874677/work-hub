import type {
  AgentMcpServer,
  EnvironmentId,
  McpGatewayServer,
  McpServerConfig,
  ProjectId,
  SkillPackageCommand,
  SkillPackageInfo,
  SkillPackageResult,
} from "@t3tools/contracts";
import type { ReactNode } from "react";

export interface Asset {
  readonly id: string;
  readonly kind: "skill" | "mcp";
  readonly name: string;
  readonly description: string;
  readonly favorite: boolean;
  readonly managed: boolean;
  readonly enabled: boolean;
  readonly status: string;
  readonly tone: "neutral" | "success" | "warning";
  readonly skill?: SkillPackageInfo;
  readonly path?: string;
  readonly providers: readonly string[];
  readonly mcp?: McpServerConfig;
  readonly discovered?: AgentMcpServer;
  readonly gateway?: McpGatewayServer;
}

export interface AssetProject {
  readonly id: ProjectId;
  readonly name: string;
  readonly groups: readonly string[];
  readonly enabled: readonly string[];
  readonly overridden: readonly string[];
}

export interface AssetGroup {
  readonly name: string;
  readonly items: readonly string[];
}

export interface AssetCenterProps {
  readonly environmentId: EnvironmentId;
  readonly directEnvironments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly environmentPicker: ReactNode;
  readonly assets: readonly Asset[];
  readonly groups: readonly AssetGroup[];
  readonly projects: readonly AssetProject[];
  readonly revision: number;
  readonly initialProjectId?: ProjectId | undefined;
  readonly canManage: boolean;
  readonly canInstall: boolean;
  readonly pending: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
  readonly favorite: (asset: Asset) => Promise<boolean>;
  readonly saveGroup: (revision: number, group: AssetGroup, remove?: boolean) => Promise<boolean>;
  readonly bind: (
    revision: number,
    project: AssetProject,
    groups: readonly string[],
    enable: readonly string[],
  ) => Promise<boolean>;
  readonly toggle: (
    asset: Asset,
    project: AssetProject | null,
    enabled: boolean | null,
  ) => Promise<boolean>;
  readonly execute: (command: SkillPackageCommand) => Promise<SkillPackageResult>;
}

export type AssetDialog =
  | { readonly kind: "add" }
  | { readonly kind: "edit" | "import" | "remove" | "update"; readonly asset: Asset };

export interface AssetDetailsProps {
  readonly center: AssetCenterProps;
  readonly asset: Asset;
  readonly close: () => void;
  readonly open: (dialog: AssetDialog) => void;
  readonly showProject: (id?: ProjectId) => void;
  readonly showGroups: () => void;
}

export interface AssetDialogsProps {
  readonly center: AssetCenterProps;
  readonly dialog: AssetDialog | null;
  readonly close: () => void;
  readonly select: (kind: Asset["kind"], name: string) => void;
}
