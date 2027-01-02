import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@codexly/ui/core/select";
import { useServerScope } from "@codexly/ui/core/server-scope";
import { Fragment, useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { shallow } from "zustand/shallow";
import { ServerScope, useServerConnections } from "./server-connections.js";

const local = "local";
const all = "all";
export type PublishSource<Data> = (id: string, value?: Data) => void;

// 每个来源在自己的上下文中执行原查询，聚合层只订阅当前页面需要的结果。切换筛选或掉线即停止订阅。
export function usePublishSource<Data>(publish: PublishSource<Data>, value: Data) {
  const id = useServerScope()?.id ?? local;
  useLayoutEffect(() => {
    publish(id, value);
  }, [id, publish, value]);
  useLayoutEffect(
    () => () => {
      publish(id);
    },
    [id, publish],
  );
}

export function useServerSources<Data extends object>() {
  const { t } = useTranslation("settings");
  const servers = useServerConnections()?.servers ?? [];
  const [selected, setSelected] = useState(all);
  const [data, setData] = useState<ReadonlyMap<string, Data>>(() => new Map());
  const publish = useCallback<PublishSource<Data>>((id, value) => {
    setData((current) => {
      if (shallow(current.get(id), value)) return current;
      const next = new Map(current);
      if (value === undefined) next.delete(id);
      else next.set(id, value);
      return next;
    });
  }, []);
  const selection = selected === local || servers.some((s) => s.id === selected) ? selected : all;
  const multiple = servers.length > 0;
  const sources = [
    { id: local, name: t("serverStatus.local"), server: undefined },
    ...servers.map((server) => ({ id: server.id, name: server.name, server })),
  ].filter(
    ({ id, server }) =>
      (selection === all || selection === id) && (!server || server.session?.status === "online"),
  );
  const values = sources.flatMap(({ id, name, server }) => {
    const value = data.get(id);
    return value ? [{ id, name: multiple ? name : "", connectionId: server?.id, value }] : [];
  });
  const render = (children: ReactNode) =>
    sources.map(({ server }) =>
      server ? (
        <ServerScope key={server.id} server={server}>
          {children}
        </ServerScope>
      ) : (
        <Fragment key={local}>{children}</Fragment>
      ),
    );
  const filter = (onChange?: () => void) =>
    multiple && (
      <Select
        value={selection}
        onValueChange={(value) => {
          setSelected(value);
          onChange?.();
        }}
      >
        <SelectTrigger aria-label={t("serverStatus.filter")} className="min-w-0 max-w-48" size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value={all}>{t("serverStatus.all")}</SelectItem>
          <SelectItem value={local}>{t("serverStatus.local")}</SelectItem>
          {servers.map(({ id, name, session }) => {
            const status = session?.status ?? "connecting";
            return (
              <SelectItem key={id} value={id} disabled={status !== "online"}>
                {name}
                {status === "online" ? "" : ` · ${t(`serverStatus.${status}`)}`}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
    );
  return {
    filter,
    multiple,
    publish,
    render,
    selection,
    values,
    unavailable: sources.length === 0,
  };
}
