import { useCallback, useEffect, useState } from "react";
import type { UpdateOffer } from "../types";
import { api, explain } from "./api";

const CHECK_EVERY = 6 * 60 * 60 * 1000;

/** Whether a newer TokenShare is out, and installing it. */
export function useUpdate() {
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [problem, setProblem] = useState("");

  const look = useCallback(async () => {
    setOffer(await api.checkUpdate());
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
      setChecked(false);
      setProblem(explain(error));
    } finally {
      setChecking(false);
    }
  }

  /** The app closes and reopens when this works. */
  async function install() {
    setProblem("");
    setInstalling(true);
    try {
      await api.installUpdate();
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setInstalling(false);
    }
  }

  return { offer, checking, checked, installing, problem, check, install };
}

export type AppUpdate = ReturnType<typeof useUpdate>;
