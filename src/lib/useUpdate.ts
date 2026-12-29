import { useCallback, useEffect, useState } from "react";
import type { UpdateOffer } from "../types";
import { api, explain } from "./api";
import { clientLog } from "./log";

const log = clientLog("update");

const CHECK_EVERY = 6 * 60 * 60 * 1000;

/** Whether a newer TokenShare is out, and installing it. */
export function useUpdate() {
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [problem, setProblem] = useState("");

  const look = useCallback(async () => {
    const next = await api.checkUpdate();
    if (next) log.info("Update available", { version: next.version });
    setOffer(next);
    setChecked(true);
  }, []);

  useEffect(() => {
    // Being offline isn't worth a message nobody asked for.
    const quietly = () => void look().catch(() => {});
    quietly();
    const timer = setInterval(quietly, CHECK_EVERY);
    return () => clearInterval(timer);
  }, [look]);

  async function check() {
    setProblem("");
    setChecking(true);
    try {
      await look();
    } catch (error) {
      const message = explain(error);
      log.warn("Update check failed", { message }, error);
      setChecked(false);
      setProblem(message);
    } finally {
      setChecking(false);
    }
  }

  /** The app closes and reopens when this works. */
  async function install() {
    log.info("Installing update", { version: offer?.version });
    setProblem("");
    setInstalling(true);
    try {
      await api.installUpdate();
    } catch (error) {
      const message = explain(error);
      log.error("Update install failed", { message }, error);
      setProblem(message);
    } finally {
      setInstalling(false);
    }
  }

  return { offer, checking, checked, installing, problem, check, install };
}

export type AppUpdate = ReturnType<typeof useUpdate>;
