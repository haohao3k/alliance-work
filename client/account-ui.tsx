import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, View } from "react-native";

export type Colors = PluginSurfaceProps["theme"]["colors"];

export function Btn({
  label,
  onPress,
  colors: c,
  selected,
  disabled,
  danger,
}: {
  label: string;
  onPress: () => void;
  colors: Colors;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingVertical: 8,
        paddingHorizontal: 11,
        borderWidth: 1,
        borderRadius: 6,
        borderColor: danger ? c.statusDanger : selected ? c.accent : c.border,
        backgroundColor: selected ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <Text style={{ color: danger ? c.statusDanger : c.foreground, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}

/** A toggle: a labelled box that is on or off. */
export function Chip({
  label,
  on,
  onPress,
  colors: c,
  disabled,
}: {
  label: string;
  on: boolean;
  onPress: () => void;
  colors: Colors;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: on, disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderRadius: 14,
        borderColor: on ? c.accent : c.border,
        backgroundColor: on ? c.surface2 : c.surface0,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <Text style={{ color: c.foreground, fontSize: 12 }}>
        {on ? "✓ " : ""}
        {label}
      </Text>
    </Pressable>
  );
}

export function Field({
  label,
  value,
  onChange,
  colors: c,
  secret,
  placeholder,
  disabled,
  onSubmit,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  colors: Colors;
  secret?: boolean;
  placeholder?: string;
  disabled?: boolean;
  onSubmit?: () => void;
}) {
  return (
    <View style={{ gap: 4, flexGrow: 1, minWidth: 140 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder={placeholder}
        editable={!disabled}
        onSubmitEditing={onSubmit}
        style={{
          color: c.foreground,
          fontSize: 13,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: 6,
          padding: 8,
          minHeight: 36,
        }}
      />
    </View>
  );
}

export const when = (epochMs: number | string | null) =>
  epochMs === null || epochMs === undefined
    ? "unknown"
    : new Date(epochMs).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
