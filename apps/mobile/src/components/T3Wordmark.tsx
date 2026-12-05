import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 94.3941 / 56.96;
  return (
    <Svg
      accessibilityLabel="Work Hub"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5309 37 94.3941 56.96"
    >
      <ThemedPath
        d="M15.53 37L27.03 37L36.5 93.96L25 93.96ZM33.27 52L44.77 52L36.5 93.96L25 93.96ZM33.27 52L44.77 52L53.04 93.96L41.54 93.96ZM51 37L62.5 37L53.04 93.96L41.54 93.96ZM68 37L79.5 37L79.5 93.96L68 93.96ZM98.42 37L109.92 37L109.92 93.96L98.42 93.96ZM79 59.5L98.92 59.5L98.92 71L79 71Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
