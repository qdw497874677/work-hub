export * from "@t3tools/shared/advertisedEndpoint";

export const personalNetworkMountPath = (url: URL): string => {
  const match = /^\/api\/personal-network\/members\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) return "";
  try {
    const id = decodeURIComponent(match[1]!);
    return id !== "." && id !== ".." && encodeURIComponent(id) === match[1]
      ? `/api/personal-network/members/${match[1]}`
      : "";
  } catch {
    return "";
  }
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = `${personalNetworkMountPath(url)}${pathname}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};
