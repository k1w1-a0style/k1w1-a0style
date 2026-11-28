import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

import { logger } from "../lib/logger";
import { runCleanupTask } from "../lib/safeCleanup";

import { GITHUB_STORAGE_KEYS } from "../shared/constants/github";

import { useProject } from "./ProjectContext";
import {
  mergeRecentRepo,
  normalizeLinkedGitHubValue,
  normalizeStoredRecentRepos,
} from "./githubContextHelpers";

type GitHubContextValue = {
  activeRepo: string | null;
  setActiveRepo: (repo: string | null) => void;
  activeBranch: string | null;
  setActiveBranch: (branch: string | null) => void;
  recentRepos: string[];
  addRecentRepo: (repo: string) => void;
  clearRecentRepos: () => void;
  replaceRecentRepos: (repos: string[]) => Promise<void>;
};

const RECENT_REPOS_KEY = GITHUB_STORAGE_KEYS.RECENT_REPOS;
const ACTIVE_REPO_KEY = GITHUB_STORAGE_KEYS.ACTIVE_REPO;
const ACTIVE_BRANCH_KEY = GITHUB_STORAGE_KEYS.ACTIVE_BRANCH;

const GitHubContext = createContext<GitHubContextValue | undefined>(undefined);

export const GitHubProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const { projectData, setLinkedRepo } = useProject();
  const [recentRepos, setRecentRepos] = useState<string[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const recentReposRef = useRef<string[]>([]);
  const recentWriteTail = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const load = async () => {
      try {
        const [storedRecent] =
          await Promise.all([
            AsyncStorage.getItem(RECENT_REPOS_KEY),
          ]);

        if (storedRecent) {
          const parsed = JSON.parse(storedRecent) as unknown;
          const normalized = normalizeStoredRecentRepos(parsed);
          recentReposRef.current = normalized;
          setRecentRepos(normalized);
        }
        await Promise.all([
          runCleanupTask(
            () => AsyncStorage.removeItem(ACTIVE_REPO_KEY),
            "[GitHubContext] remove deprecated active repo failed",
          ),
          runCleanupTask(
            () => AsyncStorage.removeItem(ACTIVE_BRANCH_KEY),
            "[GitHubContext] remove deprecated active branch failed",
          ),
        ]);
      } catch (e) {
        logger.error("[GitHubContext] Fehler beim Laden", { err: e });
      } finally {
        setHydrated(true);
      }
    };
    load();
  }, []);

  const updateRecentRepos = useCallback((update: (previous: string[]) => string[]) => {
    const write = recentWriteTail.current.then(async () => {
      const next = update(recentReposRef.current);
      await AsyncStorage.setItem(RECENT_REPOS_KEY, JSON.stringify(next));
      recentReposRef.current = next;
      setRecentRepos(next);
    });
    recentWriteTail.current = write.catch(() => undefined);
    return write;
  }, []);

  const replaceRecentRepos = useCallback((repos: string[]) =>
    updateRecentRepos(() => normalizeStoredRecentRepos(repos)), [updateRecentRepos]);

  const addRecentRepo = useCallback((repo: string) => {
    if (!repo) return;
    void updateRecentRepos((previous) => mergeRecentRepo(previous, repo)).catch((error) => {
      logger.error("[GitHubContext] RecentRepos persist failed", { error });
    });
  }, [updateRecentRepos]);

  const clearRecentRepos = useCallback(() => {
    void replaceRecentRepos([]).catch((error) => {
      logger.error("[GitHubContext] clear persist failed", { error });
    });
  }, [replaceRecentRepos]);

  const setActiveRepo = useCallback(
    (repo: string | null) => {
      const normalizedRepo = normalizeLinkedGitHubValue(repo);
      const currentRepo = normalizeLinkedGitHubValue(projectData?.linkedRepo);
      if (normalizedRepo === currentRepo) return;
      void setLinkedRepo(normalizedRepo, undefined).catch((e) => {
        logger.error("[GitHubContext] LinkedRepo update failed", { err: e });
      });
      if (repo) addRecentRepo(repo);
    },
    [addRecentRepo, projectData?.linkedRepo, setLinkedRepo],
  );

  const setActiveBranch = useCallback(
    (branch: string | null) => {
      const repo = normalizeLinkedGitHubValue(projectData?.linkedRepo);
      if (!repo) return;
      const normalizedBranch = normalizeLinkedGitHubValue(branch);
      const currentBranch = normalizeLinkedGitHubValue(projectData?.linkedBranch);
      if (normalizedBranch === currentBranch) return;
      void setLinkedRepo(repo, normalizedBranch).catch((e) => {
        logger.error("[GitHubContext] LinkedBranch update failed", { err: e });
      });
    },
    [projectData?.linkedRepo, projectData?.linkedBranch, setLinkedRepo],
  );

  const activeRepo = useMemo(
    () => (hydrated ? normalizeLinkedGitHubValue(projectData?.linkedRepo) : null),
    [hydrated, projectData?.linkedRepo],
  );
  const activeBranch = useMemo(
    () => (hydrated ? normalizeLinkedGitHubValue(projectData?.linkedBranch) : null),
    [hydrated, projectData?.linkedBranch],
  );

  const value: GitHubContextValue = useMemo(
    () => ({
      activeRepo,
      setActiveRepo,
      activeBranch,
      setActiveBranch,
      recentRepos,
      addRecentRepo,
      clearRecentRepos,
      replaceRecentRepos,
    }),
    [activeRepo, setActiveRepo, activeBranch, setActiveBranch, recentRepos, addRecentRepo, clearRecentRepos, replaceRecentRepos],
  );

  return <GitHubContext.Provider value={value}>{children}</GitHubContext.Provider>;
};

export const useGitHub = (): GitHubContextValue => {
  const ctx = useContext(GitHubContext);
  if (!ctx) throw new Error("useGitHub must be used within GitHubProvider");
  return ctx;
};
