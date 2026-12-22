import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

/** How far a row drawn under its owner is indented, per level. */
export const OWNED_THREAD_INDENT = 18;

/** Opens and closes the threads a thread started; also marks a thread an agent started. */
export function OwnedThreadRowParts(props: {
  readonly thread: EnvironmentThreadShell;
  readonly childCount: number | undefined;
  readonly expanded: boolean | undefined;
  readonly onToggle: ((thread: EnvironmentThreadShell, expanded: boolean) => void) | undefined;
  readonly textClassName: string;
  readonly tintColorClassName: string;
}) {
  return (
    <>
      {(props.childCount ?? 0) > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.expanded ? "Hide" : "Show"} owned threads`}
          accessibilityState={{ expanded: props.expanded === true }}
          hitSlop={10}
          onPress={() => props.onToggle?.(props.thread, !props.expanded)}
        >
          <Text className={props.textClassName}>
            {props.expanded ? "▾" : "▸"} {props.childCount}
          </Text>
        </Pressable>
      ) : null}
      {props.thread.source.createdBy === "agent" ? (
        <View accessibilityLabel="Started by an agent">
          <SymbolView name="robot" size={12} tintColorClassName={props.tintColorClassName} />
        </View>
      ) : null}
    </>
  );
}
