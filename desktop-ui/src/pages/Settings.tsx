import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { SearchX } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import {
  SETTINGS_TABS,
  useSettingsNav,
  type SettingsTab,
} from "@/stores/settingsNavStore";
import {
  ArrowUpRight,
  Bell,
  Bug,
  Check,
  ClipboardCopy,
  ListX,
  Copy,
  Download,
  FolderOpen,
  FolderTree,
  Gauge,
  Globe,
  Heart,
  Keyboard,
  Layers,
  ListOrdered,
  Loader2,
  Moon,
  PanelsTopLeft,
  Palette,
  Network,
  Power,
  RefreshCw,
  Rocket,
  Save,
  Star,
  X,
} from "lucide-react";
import { backend } from "@/services/backend";
import { getShowWhatsNew, setShowWhatsNew } from "@/lib/whatsNew";
import { useDownloadsStore } from "@/stores/downloadsStore";
import { saveTheme, THEME_LABELS, useThemeStore, type Theme } from "@/stores/themeStore";
import { CATEGORY_LABELS, formatBytes } from "@/lib/utils";
import type {
  Category,
  CategoryRule,
  QueueDoneAction,
  Settings,
  ToolsStatus,
} from "@/types";
import { Checkbox } from "@/components/ui/Checkbox";

/** Lowercased search text; Fields that don't match render nothing. */
const SearchCtx = createContext("");

/** The built-in categories, in the order the panel lists them. */
const CATEGORIES: Category[] = [
  "Video",
  "Music",
  "Programs",
  "Archives",
  "Documents",
  "Images",
  "Other",
];

export function SettingsPage() {
  const settings = useDownloadsStore((s) => s.settings);
  const saveSettings = useDownloadsStore((s) => s.saveSettings);

  const [form, setForm] = useState<Settings | null>(settings);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  // The page and search live in the sidebar (Settings expands there).
  const tab = useSettingsNav((s) => s.tab);
  const query = useSettingsNav((s) => s.query);
  const setQuery = useSettingsNav((s) => s.setQuery);

  // Fields hide themselves when they don't match the search, so whether
  // anything matched is read from what actually rendered: a setting row
  // (<section>) or a whole panel (data-panel). No second list to keep in sync.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [noMatches, setNoMatches] = useState(false);
  useLayoutEffect(() => {
    const searching = query.trim() !== "";
    const found = !!bodyRef.current?.querySelector("section, [data-panel]");
    setNoMatches(searching && !found);
  }, [query, tab, form]);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  if (!form) {
    return (
      <div className="flex-1 flex items-center justify-center text-sm text-ink-muted">
        Загрузка настроек…
      </div>
    );
  }

  const update = (patch: Partial<Settings>) => {
    setForm({ ...form, ...patch });
    setSaved(false);
  };

  const browse = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const dir = await open({
      directory: true,
      defaultPath: form.downloadDir || undefined,
      title: "Выберите папку для загрузок по умолчанию",
    });
    if (typeof dir === "string") update({ downloadDir: dir });
  };

  const save = async () => {
    setError(null);
    try {
      await saveSettings(form);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      setError(String(e));
    }
  };

  const dirty = JSON.stringify(form) !== JSON.stringify(settings);
  const current = SETTINGS_TABS.find((t) => t.id === tab)!;
  const q = query.trim().toLowerCase();
  // Searching shows matching settings from every page at once.
  const show = (t: SettingsTab) => (q ? true : tab === t);
  // Video and Updates are whole panels, matched on their page name and blurb.
  const showPanel = (t: SettingsTab) => {
    if (!q) return tab === t;
    const meta = SETTINGS_TABS.find((x) => x.id === t)!;
    return `${meta.label} ${meta.blurb}`.toLowerCase().includes(q);
  };
  // Save only matters with something to save (or a result to report).
  // Video and Updates act on their own (install, check, update) and hold no
  // form fields, so the pill would offer to save something not on screen.
  // Changes made elsewhere stay pending and the pill returns on those pages.
  const actsImmediately =
    !q && (tab === "updates" || tab === "video" || tab === "about");
  const showSaveBar = !actsImmediately && (dirty || saved || !!error);

  return (
    <div className="@container/settings relative flex-1 min-h-0 min-w-0 flex flex-col">
      {/* No frame around the page: content sits on the app surface at a
          readable width, aligned with the sidebar instead of floating. */}
      <motion.div
        key={q ? "search" : tab}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.15 }}
        className="flex-1 overflow-auto"
      >
        {/* Same panel as the Dashboard's: one per Settings page, full width,
            p-4 around it. pb leaves room for the floating save pill. */}
        <div className="p-4 pb-24">
          <div className="rounded-[10px] bg-card border border-overlay/[0.06] overflow-hidden">
            <div className="px-5 py-4 border-b border-overlay/[0.06]">
              <h1 className="text-sm font-semibold text-ink mb-1">
                {q ? `Результаты по запросу «${query.trim()}»` : current.label}
              </h1>
              <p className="text-[11px] text-ink-muted">
                {q ? "Совпадения во всех разделах" : current.blurb}
              </p>
            </div>
            <div className="px-5" ref={bodyRef}>
            {noMatches && (
              <div className="py-12 flex flex-col items-center gap-2 text-center">
                <SearchX className="w-6 h-6 text-ink-faint" />
                <p className="text-sm text-ink">Настройки по запросу «{query.trim()}» не найдены</p>
                <p className="text-[11px] text-ink-muted">
                  Попробуйте другое слово, например «скорость», «папка» или «прокси».
                </p>
                <button
                  onClick={() => setQuery("")}
                  className="mt-2 px-3 py-1.5 rounded-lg bg-overlay/[0.06] border border-control text-xs text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
                >
                  Очистить поиск
                </button>
              </div>
            )}
            <SearchCtx.Provider value={q}>

        {show("downloads") && (<>
        <Field
          icon={FolderOpen}
          label="Папка загрузок по умолчанию"
          hint="Сюда сохраняются файлы, если не выбрана другая папка"
        >
          <div className="flex gap-2">
            <input
              value={form.downloadDir}
              onChange={(e) => update({ downloadDir: e.target.value })}
              className="flex-1 bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
            />
            <button
              onClick={browse}
              className="px-3 rounded-lg bg-overlay/[0.06] border border-control text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
            >
              Обзор…
            </button>
          </div>
        </Field>

        <>
          <Field
            icon={ListOrdered}
            label="Одновременные загрузки"
            hint="Остальные ждут в очереди. От 1 до 10 загрузок одновременно"
          >
            <NumberInput
              value={form.maxConcurrent}
              min={1}
              max={10}
              onChange={(v) => update({ maxConcurrent: v })}
            />
          </Field>

          <Field
            icon={Layers}
            label="Соединений на загрузку"
            hint="Количество частей файла, загружаемых параллельно, от 1 до 32"
          >
            <NumberInput
              value={form.segmentsPerDownload}
              min={1}
              max={32}
              onChange={(v) => update({ segmentsPerDownload: v })}
            />
          </Field>
        </>

        <Field
          icon={Gauge}
          label="Ограничение скорости (КБ/с)"
          hint="0 снимает ограничение. Лимит общий для всех загрузок"
        >
          <NumberInput
            value={form.speedLimitKbps}
            min={0}
            max={10_000_000}
            onChange={(v) => update({ speedLimitKbps: v })}
          />
        </Field>

        <Field
          icon={Moon}
          label="Расписание ограничения скорости"
          hint="В указанные часы загрузки идут на полной скорости. В остальное время действует заданный лимит"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.schedulerEnabled}
              onChange={(e) => update({ schedulerEnabled: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Ограничивать скорость в часы пик
            </span>
          </label>
          {form.schedulerEnabled && (
            <div className="grid grid-cols-3 gap-4 mt-3">
              <div>
                <span className="text-[11px] text-ink-muted block mb-1.5">
                  Полная скорость с
                </span>
                <input
                  type="time"
                  value={toHHMM(form.offpeakStartMin)}
                  onChange={(e) =>
                    update({ offpeakStartMin: fromHHMM(e.target.value) })
                  }
                  className="w-full bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
                />
              </div>
              <div>
                <span className="text-[11px] text-ink-muted block mb-1.5">
                  До
                </span>
                <input
                  type="time"
                  value={toHHMM(form.offpeakEndMin)}
                  onChange={(e) =>
                    update({ offpeakEndMin: fromHHMM(e.target.value) })
                  }
                  className="w-full bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
                />
              </div>
              <div>
                <span className="text-[11px] text-ink-muted block mb-1.5">
                  Лимит в часы пик (КБ/с)
                </span>
                <NumberInput
                  value={form.peakLimitKbps}
                  min={0}
                  max={10_000_000}
                  onChange={(v) => update({ peakLimitKbps: v })}
                />
              </div>
            </div>
          )}
        </Field>

        <Field
          icon={Network}
          label="Прокси"
          hint="http://host:port or socks5://host:port, with optional user:pass@. Applies to all downloads including video grabbing. Leave empty for a direct connection"
        >
          <input
            value={form.proxyUrl}
            onChange={(e) => update({ proxyUrl: e.target.value })}
            placeholder="Прямое соединение без прокси"
            spellCheck={false}
            className="w-full bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink font-mono placeholder:text-ink-faint placeholder:font-sans px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
          />
        </Field>
        </>)}

        {show("general") && (<>
        <ThemeField />
        <Field
          icon={PanelsTopLeft}
          label="Окно прогресса"
          hint="Показывает текущие загрузки справа внизу, пока главное окно свёрнуто"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.showProgressOnMinimize}
              onChange={(e) => update({ showProgressOnMinimize: e.target.checked })}
            />
            <span className="text-[13px] text-ink-mid">Показывать при сворачивании</span>
          </label>
        </Field>
        <Field icon={Bell} label="Уведомления" hint="">
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.notifyOnComplete}
              onChange={(e) => update({ notifyOnComplete: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Сообщать о завершении загрузки
            </span>
          </label>
          <label
            className={`flex items-center gap-2.5 select-none py-1 ${
              form.notifyOnComplete ? "cursor-pointer" : "opacity-50"
            }`}
          >
            <Checkbox
              checked={form.soundOnComplete}
              disabled={!form.notifyOnComplete}
              onChange={(e) => update({ soundOnComplete: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Воспроизводить системный звук уведомления
            </span>
          </label>
        </Field>

        <Field
          icon={Keyboard}
          label="Сочетания клавиш"
          hint="Действуют в любом приложении, даже когда Apex свёрнут в трей. Пока они включены, другие приложения не смогут использовать эти сочетания"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.globalHotkeys}
              onChange={(e) => update({ globalHotkeys: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">Включить глобальные сочетания клавиш</span>
          </label>
          <div className="mt-1.5 space-y-1 text-[11px] text-ink-muted">
            <p>
              <Kbd>Ctrl</Kbd> + <Kbd>Shift</Kbd> + <Kbd>Alt</Kbd> + <Kbd>P</Kbd>{" "}
              Приостановить все загрузки или возобновить их, если все на паузе
            </p>
            <p>
              <Kbd>Ctrl</Kbd> + <Kbd>Shift</Kbd> + <Kbd>Alt</Kbd> + <Kbd>A</Kbd>{" "}
              Открыть окно добавления загрузки со скопированной ссылкой
            </p>
          </div>
        </Field>

        <Field
          icon={ListX}
          label="Завершённые загрузки"
          hint="Файл остаётся на диске. При повторном скачивании предупреждение о дубликате не появится"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.removeCompleted}
              onChange={(e) => update({ removeCompleted: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Убирать загрузки из списка после завершения
            </span>
          </label>
        </Field>

        <Field
          icon={ClipboardCopy}
          label="Буфер обмена"
          hint="Предлагает скачать файл, когда вы копируете ссылку"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.watchClipboard}
              onChange={(e) => update({ watchClipboard: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Искать ссылки на загрузки в буфере обмена
            </span>
          </label>
        </Field>
        </>)}

        {show("folders") && (<>
        <Field
          icon={FolderTree}
          label="Сортировка по папкам"
          hint="Размещает файлы по категориям «Видео», «Музыка», «Программы» и другим. Для каждой можно указать папку, в том числе на другом диске, и добавить расширения"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.autoOrganize}
              onChange={(e) => update({ autoOrganize: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Раскладывать загрузки по папкам категорий
            </span>
          </label>
          {/* Always visible so people can see per-category folders exist (#29);
              dimmed and inert until sorting is switched on. */}
          {!form.autoOrganize && (
            <p className="text-xs text-ink-faint mt-2">
              Включите сортировку, чтобы использовать эти папки.
            </p>
          )}
          <div
            inert={!form.autoOrganize}
            className={form.autoOrganize ? undefined : "opacity-40 select-none"}
          >
            <CategoryRules
              rules={form.categoryRules}
              downloadDir={form.downloadDir}
              onChange={(categoryRules) => update({ categoryRules })}
            />
          </div>
        </Field>
        </>)}

        {show("general") && (<>
        <Field
          icon={Rocket}
          label="Запуск с Windows"
          hint="При входе в систему Apex запускается в трее и сразу принимает загрузки из браузера"
        >
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.launchAtStartup}
              onChange={(e) => update({ launchAtStartup: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Запускать Apex при входе в систему
            </span>
          </label>
        </Field>

        <Field
          icon={Power}
          label="После завершения очереди"
          hint="Действие выполняется через 30 секунд после окончания загрузок. Его можно отменить. Запланированные загрузки учитываются, приостановленные пропускаются"
        >
          <select
            value={form.queueDoneAction}
            onChange={(e) =>
              update({ queueDoneAction: e.target.value as QueueDoneAction })
            }
            className="w-full bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors"
          >
            <option value="none" className="bg-raised text-ink">Ничего не делать</option>
            <option value="sleep" className="bg-raised text-ink">Спящий режим</option>
            <option value="hibernate" className="bg-raised text-ink">Гибернация</option>
            <option value="shutdown" className="bg-raised text-ink">Выключить компьютер</option>
          </select>
        </Field>
        </>)}

        {showPanel("updates") && (
          <div data-panel className="py-5 border-b border-overlay/[0.04] last:border-b-0">
            <AppUpdatesSection />
          </div>
        )}

        {showPanel("about") && (
          <div data-panel className="py-5 border-b border-overlay/[0.04] last:border-b-0">
            <AboutSection />
          </div>
        )}

        {showPanel("video") && (
          <div data-panel className="py-5 border-b border-overlay/[0.04] last:border-b-0">
            <VideoGrabberSection />
          </div>
        )}

        {show("browser") && (<>
        <p hidden={!!q} className="text-[11px] text-ink-muted mb-4 leading-relaxed">
          Установите расширение из папки{" "}
          <code className="text-ink-mid">browser-extension</code> и вставьте токен в его окно.
          В Chrome и Edge откройте <code>chrome://extensions</code> и выберите «Загрузить распакованное расширение».
          В Firefox используйте «Загрузить временное дополнение» на странице <code>about:debugging</code>.
        </p>

        <Field icon={ClipboardCopy} label="Перехват загрузок" hint="">
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.captureEnabled}
              onChange={(e) => update({ captureEnabled: e.target.checked })}
            />
            <span className="text-sm text-ink-mid">
              Принимать загрузки из расширения браузера
            </span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.captureConfirm}
              disabled={!form.captureEnabled}
              onChange={(e) => update({ captureConfirm: e.target.checked })}
            />
            <span className="text-sm text-ink-mid disabled:opacity-40">
              Запрашивать подтверждение перед каждой загрузкой
            </span>
          </label>
          <label className="flex items-center gap-2.5 cursor-pointer select-none py-1">
            <Checkbox
              checked={form.showProgressWindow}
              disabled={!form.captureEnabled}
              onChange={(e) => update({ showProgressWindow: e.target.checked })}
            />
            <span className="text-sm text-ink-mid disabled:opacity-40">
              Показывать окно прогресса при загрузке из браузера или скачивании видео
            </span>
          </label>
        </Field>

        {form.captureAllowedHosts.length > 0 && (
          <Field
            icon={Globe}
            label="Разрешённые сайты"
            hint="Загрузки с этих сайтов начинаются без подтверждения. Нажмите ×, чтобы убрать сайт"
          >
            <div className="flex flex-wrap gap-1.5">
              {form.captureAllowedHosts.map((h) => (
                <span
                  key={h}
                  className="flex items-center gap-1 pl-2.5 pr-1.5 py-1 rounded-full bg-overlay/[0.06] border border-control text-xs text-ink-mid"
                >
                  {h}
                  <button
                    onClick={() =>
                      update({
                        captureAllowedHosts: form.captureAllowedHosts.filter(
                          (x) => x !== h
                        ),
                      })
                    }
                    className="text-ink-muted hover:text-error-soft transition-colors"
                    title={`Убрать ${h}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </Field>
        )}

        <Field
          icon={Copy}
          label="Токен подключения"
          hint="Расширение использует этот токен для подключения. Замените его, если он стал известен посторонним"
        >
          <div className="flex gap-2">
            <code className="flex-1 bg-overlay/[0.04] border border-control rounded-lg text-xs text-ink font-mono px-3 py-2.5 truncate select-text">
              {form.captureToken || "-"}
            </code>
            <button
              onClick={async () => {
                const { writeText } = await import(
                  "@tauri-apps/plugin-clipboard-manager"
                );
                await writeText(form.captureToken);
                setTokenCopied(true);
                setTimeout(() => setTokenCopied(false), 1500);
              }}
              className="px-3 rounded-lg bg-overlay/[0.06] border border-control text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
              title="Копировать токен"
            >
              {tokenCopied ? (
                <Check className="w-4 h-4 text-success" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
            </button>
            <button
              onClick={async () => {
                if (!confirmRegen) {
                  setConfirmRegen(true);
                  setTimeout(() => setConfirmRegen(false), 4000);
                  return;
                }
                setConfirmRegen(false);
                const s = await backend.regenerateCaptureToken();
                setForm(s);
                useDownloadsStore.setState({ settings: s });
              }}
              className={
                confirmRegen
                  ? "px-3 rounded-lg bg-warning/15 border border-warning/40 text-warning transition-colors"
                  : "px-3 rounded-lg bg-overlay/[0.06] border border-control text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
              }
              title={
                confirmRegen
                  ? "Потребуется заново подключить каждый браузер. Нажмите ещё раз, чтобы заменить токен"
                  : "Заменить токен"
              }
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
        </Field>

        <Field
          icon={Layers}
          label="Порт перехвата"
          hint="Укажите тот же порт в расширении. Изменение вступит в силу после перезапуска Apex"
        >
          <NumberInput
            value={form.capturePort}
            min={1024}
            max={65535}
            onChange={(v) => update({ capturePort: v })}
          />
        </Field>
        </>)}
            </SearchCtx.Provider>
            </div>
          </div>
        </div>
      </motion.div>

      {/* A floating pill, only while there's something to save. It rises
          from the bottom edge and drops back the same way. */}
      <AnimatePresence initial={false}>
        {showSaveBar && (
          <motion.div
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 24, opacity: 0 }}
            transition={{ type: "spring", bounce: 0, duration: 0.3 }}
            className="absolute bottom-5 left-1/2 -translate-x-1/2 z-20 max-w-[calc(100%-2rem)] rounded-xl bg-raised/80 border border-control backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.45)]"
          >
            <div className="pl-1.5 @md/settings:pl-4 pr-1.5 py-1.5 flex items-center gap-3 whitespace-nowrap">
              {saved ? (
                <span className="text-xs text-success font-medium">Сохранено ✓</span>
              ) : (
                <span className="hidden @md/settings:inline text-xs text-ink-mid">
                  Несохранённые изменения
                </span>
              )}
              {error && <p className="text-xs text-error-soft max-w-xs truncate">{error}</p>}
              {dirty && (
                <>
                  <button
                    onClick={() => setForm(settings)}
                    className="px-3 py-1.5 rounded-lg text-sm text-ink-muted hover:text-ink hover:bg-overlay/[0.05] transition-colors"
                  >
                    Отменить
                  </button>
                  <button
                    onClick={save}
                    className="px-4 py-1.5 rounded-lg bg-accent-button hover:bg-accent-hover text-on-accent text-sm font-semibold flex items-center gap-2 transition-colors"
                  >
                    <Save className="w-3.5 h-3.5" />
                    Сохранить
                  </button>
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** App version + manual update check (updates come from GitHub Releases). */
function AppUpdatesSection() {
  const [version, setVersion] = useState("");
  const [state, setState] = useState<
    "idle" | "checking" | "none" | "installing" | "error"
  >("idle");
  const [available, setAvailable] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showWhatsNew, setShowWhatsNewState] = useState(true);
  const [selfUpdates, setSelfUpdates] = useState(true);

  useEffect(() => {
    getShowWhatsNew().then(setShowWhatsNewState);
    backend.updaterEnabled().then(setSelfUpdates).catch(() => {});
    import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then(setVersion)
      .catch(() => {});
  }, []);

  const checkNow = async () => {
    setState("checking");
    setError(null);
    setAvailable(null);
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (update) {
        setAvailable(update.version);
        setState("idle");
      } else {
        setState("none");
      }
    } catch (e) {
      setError(String(e));
      setState("error");
    }
  };

  const installNow = async () => {
    setState("installing");
    setError(null);
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (!update) {
        setState("none");
        return;
      }
      let total = 0;
      let done = 0;
      await update.downloadAndInstall((ev) => {
        if (ev.event === "Started") total = ev.data.contentLength ?? 0;
        if (ev.event === "Progress") {
          done += ev.data.chunkLength;
          setProgress({ done, total });
        }
      });
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (e) {
      setError(String(e));
      setState("error");
      setProgress(null);
    }
  };

  return (
    <>
      <p className="text-[11px] text-ink-muted mb-4 leading-relaxed">
        Apex {version ? `v${version}` : ""}.{" "}
        {selfUpdates
          ? "Обновления скачиваются с GitHub и проверяются перед установкой."
          : "Эта сборка обновляется вручную."}
      </p>
      <div className={selfUpdates ? "flex items-center gap-3 mb-5" : "hidden"}>
        <button
          onClick={available ? installNow : checkNow}
          disabled={state === "checking" || state === "installing"}
          className="px-4 py-2 rounded-lg bg-overlay/[0.06] border border-control text-xs font-medium text-ink-muted hover:text-ink hover:bg-overlay/[0.1] disabled:opacity-50 flex items-center gap-1.5 transition-colors"
        >
          {(state === "checking" || state === "installing") && (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          )}
          {state === "installing"
            ? progress?.total
              ? `Установка… ${Math.round((progress.done / progress.total) * 100)}%`
              : "Установка…"
            : available
            ? `Установить v${available} и перезапустить`
            : state === "checking"
            ? "Проверка…"
            : "Проверить обновления"}
        </button>
        {state === "none" && (
          <span className="text-xs text-success">Установлена последняя версия ✓</span>
        )}
        {available && state !== "installing" && (
          <span className="text-xs text-warning">Доступно обновление v{available}</span>
        )}
      </div>
      <label className="flex items-center gap-2.5 cursor-pointer select-none mb-5">
        <Checkbox
          checked={showWhatsNew}
          onChange={(e) => {
            void setShowWhatsNew(e.target.checked);
            setShowWhatsNewState(e.target.checked);
          }}
        />
        <span className="text-sm text-ink-mid">Показывать список изменений после обновлений</span>
      </label>
      {error && <p className="text-xs text-error-soft mb-4 break-all">{error}</p>}

      <div className="mt-5 pt-4 border-t border-overlay/[0.04]">
        <button
          onClick={() => void backend.openLogFolder().catch(() => {})}
          className="px-3 py-2 rounded-lg bg-overlay/[0.06] border border-control text-xs text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
        >
          Открыть папку журналов
        </button>
        <p className="text-[11px] text-ink-faint mt-2 leading-relaxed">
          В apex.log записываются повторные попытки и причины перезапуска загрузок. Журнал хранится на этом компьютере, и его можно приложить к отчёту об ошибке. Параметры ссылок и токены доступа в журнал не попадают.
        </p>
      </div>
    </>
  );
}

const UPSTREAM_REPO = "https://github.com/ThembaTman0/apex-download-manager";

function openExternal(url: string) {
  import("@tauri-apps/plugin-opener")
    .then(({ openUrl }) => openUrl(url))
    .catch(() => window.open(url, "_blank", "noopener"));
}

/** Who makes Apex, where it lives, and how to help or report a problem. */
function AboutSection() {
  const [version, setVersion] = useState("");
  useEffect(() => {
    import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then(setVersion)
      .catch(() => {});
  }, []);

  // One grouped list, macOS Settings style: a tinted icon tile per row,
  // hairline dividers inset past the tile, an arrow saying "opens outside".
  const links: { icon: React.ElementType; label: string; hint: string; url: string }[] = [
    { icon: Star, label: "Поставить звезду на GitHub", hint: "Помогите другим узнать об Apex", url: UPSTREAM_REPO },
    { icon: Bug, label: "Сообщить об ошибке", hint: "При проблемах с загрузкой приложите apex.log из раздела «Обновления»", url: `${UPSTREAM_REPO}/issues/new/choose` },
    { icon: Globe, label: "Сайт", hint: "apexdownloadmanager.com", url: "https://apexdownloadmanager.com/" },
    { icon: Heart, label: "Поддержать на Ko-fi", hint: "На сертификат подписи кода", url: "https://ko-fi.com/thembatman0" },
  ];

  return (
    <div className="max-w-md mx-auto">
      <div className="flex flex-col items-center text-center pt-2 pb-6">
        <img
          src="/apex-icon.png"
          alt=""
          className="w-16 h-16 rounded-[18px] shadow-[0_8px_24px_rgba(0,0,0,0.35)] mb-3"
          onError={(e) => (e.currentTarget.style.display = "none")}
        />
        <p className="text-[17px] font-semibold text-ink tracking-[-0.01em] leading-tight">
          Apex Download Manager
        </p>
        <p className="mt-1 text-xs text-ink-muted tabular-nums">
          {version ? `Версия ${version}` : " "}
        </p>
        <p className="mt-2 text-xs text-ink-muted">
          Свободная программа с открытым исходным кодом. Автор — Темба Нгобени, ЮАР.
        </p>
        <p className="mt-1 text-xs text-ink-muted">
          На русский перевёл{" "}
          <a
            href="https://github.com/Nanitnet"
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault();
              openExternal(event.currentTarget.href);
            }}
            className="text-accent-ink underline underline-offset-2"
          >
            Nanitnet
          </a>
        </p>
      </div>

      <p className="mb-6 text-xs text-ink-muted leading-relaxed text-center text-balance">
        Apex загружает файлы через несколько соединений (до 32) и распределяет между ними работу по ходу загрузки. Загрузки можно продолжить после перезапуска. Расширение передаёт загрузки вместе с файлами cookie, а раздел «Скачать видео» сохраняет ролики с большинства сайтов. Ядро написано на Rust и экономно расходует память.
      </p>

      <div className="rounded-xl bg-overlay/[0.04] border border-control overflow-hidden">
        {links.map(({ icon: Icon, label, hint, url }, i) => (
          <button
            key={label}
            onClick={() => openExternal(url)}
            className="group relative w-full flex items-center gap-3 text-left pl-3 pr-3.5 py-2.5 hover:bg-overlay/[0.04] active:bg-overlay/[0.07] transition-colors duration-100 focus-visible:outline-none focus-visible:bg-overlay/[0.06]"
          >
            {i > 0 && <span aria-hidden className="absolute top-0 left-[40px] right-0 h-px bg-overlay/[0.07]" />}
            <Icon className="w-4 h-4 text-ink-muted shrink-0" />
            <span className="flex-1 min-w-0">
              <span className="block text-[13px] text-ink leading-tight">{label}</span>
              <span className="block text-[11px] text-ink-muted leading-snug mt-0.5 truncate">{hint}</span>
            </span>
            <ArrowUpRight className="w-3.5 h-3.5 text-ink-faint shrink-0 group-hover:text-ink-muted transition-colors" />
          </button>
        ))}
      </div>

      <p className="mt-5 text-[11px] text-ink-faint leading-relaxed text-center text-balance">
        Apex работает без аккаунта, рекламы и телеметрии. Программа не отправляет сведения о вас и ваших загрузках.
      </p>
      <p className="mt-1.5 text-[11px] text-center">
        <button onClick={() => openExternal("https://apexdownloadmanager.com/privacy.html")} className="text-ink-muted hover:text-ink transition-colors">
          Конфиденциальность
        </button>
        <span className="text-ink-faint mx-2">·</span>
        <button onClick={() => openExternal(`${UPSTREAM_REPO}/blob/main/LICENSE`)} className="text-ink-muted hover:text-ink transition-colors">
          Лицензия GPL-3.0
        </button>
      </p>
    </div>
  );
}

// Linux users get FFmpeg from their package manager instead of a download.
const IS_LINUX = navigator.userAgent.includes("Linux");
const FFMPEG_PACKAGE_COMMANDS = [
  { distro: "Ubuntu / Debian", cmd: "sudo apt install ffmpeg" },
  { distro: "Fedora", cmd: "sudo dnf install ffmpeg" },
  { distro: "Arch", cmd: "sudo pacman -S ffmpeg" },
];

// The status check runs each tool (a few seconds), and Settings now remounts
// this panel every time its page is opened. Keep the last answers for the
// session; Recheck and installs refresh them.
let cachedTools: ToolsStatus | null = null;
let cachedUpdate: string | null | undefined; // undefined = not checked yet

/** yt-dlp / ffmpeg status with one-click installers. */
function VideoGrabberSection() {
  const [tools, setToolsState] = useState<ToolsStatus | null>(cachedTools);
  const setTools = (s: ToolsStatus) => {
    cachedTools = s;
    setToolsState(s);
  };
  // False until the first status check answers (it runs each tool, so it takes a moment).
  const [statusKnown, setStatusKnown] = useState(cachedTools !== null);
  const [installing, setInstalling] = useState<"yt-dlp" | "ffmpeg" | "deno" | null>(null);
  const [progress, setProgress] = useState<{ downloaded: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updateAvailable, setUpdateAvailableState] = useState<string | null>(
    cachedUpdate ?? null
  );
  const setUpdateAvailable = (v: string | null) => {
    cachedUpdate = v;
    setUpdateAvailableState(v);
  };
  const [checking, setChecking] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const recheck = async () => {
    setChecking(true);
    setError(null);
    try {
      setTools(await backend.ytdlpStatus());
    } catch (e) {
      setError(String(e));
    } finally {
      setChecking(false);
    }
  };

  const copyCmd = async (cmd: string) => {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(cmd);
    setCopiedCmd(cmd);
    setTimeout(() => setCopiedCmd(null), 1500);
  };

  useEffect(() => {
    if (cachedTools === null) {
      backend
        .ytdlpStatus()
        .then(setTools)
        .catch(() => {})
        .finally(() => setStatusKnown(true));
    }
    if (cachedUpdate === undefined) {
      backend
        .ytdlpCheckUpdate()
        .then((u) => setUpdateAvailable(u.outdated ? u.latest : null))
        .catch(() => {});
    }
    let unlisten: (() => void) | undefined;
    backend
      .onToolsProgress((p) => setProgress({ downloaded: p.downloaded, total: p.total }))
      .then((fn) => (unlisten = fn));
    return () => unlisten?.();
  }, []);

  const install = async (tool: "yt-dlp" | "ffmpeg" | "deno") => {
    setInstalling(tool);
    setProgress(null);
    setError(null);
    try {
      const s =
        tool === "yt-dlp"
          ? await backend.installYtdlp()
          : tool === "deno"
            ? await backend.installDeno()
            : await backend.installFfmpeg();
      setTools(s);
      if (tool === "yt-dlp") setUpdateAvailable(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setInstalling(null);
      setProgress(null);
    }
  };

  return (
    <>
      <p className="text-[11px] text-ink-muted mb-4 leading-relaxed">
        «Скачать видео» сохраняет видео и аудио с YouTube и более тысячи других сайтов с помощью <code className="text-ink-mid">yt-dlp</code>. FFmpeg is optional;
        it unlocks the highest resolutions by merging separate video and audio
        streams. Deno lets yt-dlp see YouTube's full list of qualities.
      </p>

      <ToolRow
        name="yt-dlp"
        required
        status={
          tools?.ytdlpPath
            ? `Установлен${tools.ytdlpVersion ? ` · v${tools.ytdlpVersion}` : ""}${
                updateAvailable ? ` · доступно обновление (v${updateAvailable})` : ""
              }`
            : "Не установлен"
        }
        ok={!!tools?.ytdlpPath && !updateAvailable}
        installing={installing === "yt-dlp"}
        progress={installing === "yt-dlp" ? progress : null}
        onInstall={() => install("yt-dlp")}
        installLabel={tools?.ytdlpPath ? "Обновить" : "Установить"}
        disabled={installing !== null}
        loading={!statusKnown}
      />
      <ToolRow
        name="FFmpeg"
        status={
          tools?.ffmpegPath
            ? `Installed${tools.ffmpegVersion ? ` · ${/^\d/.test(tools.ffmpegVersion) ? "v" : ""}${tools.ffmpegVersion}` : ""}`
            : "Не установлен · доступны не все варианты качества"
        }
        ok={!!tools?.ffmpegPath}
        installing={IS_LINUX ? checking : installing === "ffmpeg"}
        progress={installing === "ffmpeg" ? progress : null}
        onInstall={IS_LINUX ? recheck : () => install("ffmpeg")}
        installLabel={IS_LINUX ? "Проверить снова" : tools?.ffmpegPath ? "Переустановить" : "Установить (~180 МБ)"}
        busyLabel={IS_LINUX ? "Проверка…" : undefined}
        icon={IS_LINUX ? <RefreshCw className="w-3.5 h-3.5" /> : undefined}
        disabled={installing !== null || checking}
        loading={!statusKnown}
      />
      <ToolRow
        name="Deno"
        status={
          tools?.denoPath
            ? `Installed${tools.denoVersion ? ` · v${tools.denoVersion}` : ""}`
            : "Не установлен · на YouTube может быть меньше вариантов качества"
        }
        ok={!!tools?.denoPath}
        installing={installing === "deno"}
        progress={installing === "deno" ? progress : null}
        onInstall={() => install("deno")}
        installLabel={tools?.denoPath ? "Переустановить" : "Установить (~45 МБ)"}
        disabled={installing !== null || checking}
        loading={!statusKnown}
      />
      {IS_LINUX && tools && !tools.ffmpegPath && (
        <div className="-mt-1 mb-3 rounded-lg bg-overlay/[0.03] border border-overlay/[0.06] px-3.5 py-3">
          <p className="text-[11px] text-ink-muted mb-2">
            Установите FFmpeg через менеджер пакетов, затем нажмите «Проверить снова»:
          </p>
          {FFMPEG_PACKAGE_COMMANDS.map(({ distro, cmd }) => (
            <div key={cmd} className="flex items-center gap-2 py-0.5">
              <span className="text-[11px] text-ink-muted w-28 shrink-0">{distro}</span>
              <code className="flex-1 min-w-0 truncate text-[11px] text-ink-mid">{cmd}</code>
              <button
                onClick={() => copyCmd(cmd)}
                aria-label={`Копировать ${cmd}`}
                className="text-ink-muted hover:text-ink transition-colors shrink-0"
              >
                {copiedCmd === cmd ? (
                  <Check className="w-3.5 h-3.5 text-success" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          ))}
        </div>
      )}
      {error && <p className="text-xs text-error-soft mb-4 break-all">{error}</p>}
    </>
  );
}

function ToolRow({
  name,
  required,
  status,
  ok,
  installing,
  progress,
  onInstall,
  installLabel,
  busyLabel = "Установка…",
  icon,
  disabled,
  loading,
}: {
  name: string;
  required?: boolean;
  status: string;
  ok: boolean;
  installing: boolean;
  progress: { downloaded: number; total: number } | null;
  onInstall: () => void;
  installLabel: string;
  busyLabel?: string;
  icon?: React.ReactNode;
  disabled: boolean;
  /** Status not known yet: neutral dot and "Checking…" instead of a false "Not installed". */
  loading?: boolean;
}) {
  if (loading) {
    status = "Проверка…";
    disabled = true;
  }
  return (
    <div className="flex items-center gap-3 mb-3 rounded-lg bg-overlay/[0.03] border border-overlay/[0.06] px-3.5 py-3">
      <span
        className={`w-2 h-2 rounded-full shrink-0 ${
          loading ? "bg-ink-faint" : ok ? "bg-success" : "bg-warning"
        }`}
      />
      <div className="flex-1 min-w-0">
        <p className="text-sm text-ink font-medium">
          {name}
          {required && <span className="text-[10px] text-ink-muted ml-1.5">обязательно</span>}
        </p>
        <p className="text-[11px] text-ink-muted truncate">
          {installing && progress
            ? `Загрузка… ${formatBytes(progress.downloaded)}${progress.total ? ` / ${formatBytes(progress.total)}` : ""}`
            : status}
        </p>
      </div>
      <button
        onClick={onInstall}
        disabled={disabled}
        className="px-3 py-1.5 rounded-lg bg-overlay/[0.06] border border-control text-xs font-medium text-ink-muted hover:text-ink hover:bg-overlay/[0.1] disabled:opacity-50 flex items-center gap-1.5 transition-colors shrink-0"
      >
        {installing ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        ) : (
          (icon ?? <Download className="w-3.5 h-3.5" />)
        )}
        {installing ? busyLabel : installLabel}
      </button>
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="px-1.5 py-0.5 rounded bg-overlay/[0.06] border border-control font-mono text-[10px] text-ink-mid">
      {children}
    </kbd>
  );
}

/** Minutes-since-midnight ↔ the "HH:MM" value of an <input type="time">. */
function toHHMM(min: number): string {
  const h = String(Math.floor(min / 60)).padStart(2, "0");
  const m = String(min % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function fromHHMM(v: string): number {
  const [h, m] = v.split(":").map(Number);
  return ((h || 0) * 60 + (m || 0)) % (24 * 60);
}

/** Per-category destination and extra file types. A category with nothing
 *  filled in keeps its defaults, so the whole panel can be ignored. */
function CategoryRules({
  rules,
  downloadDir,
  onChange,
}: {
  rules: CategoryRule[];
  downloadDir: string;
  onChange: (rules: CategoryRule[]) => void;
}) {
  const ruleFor = (category: Category): CategoryRule =>
    rules.find((r) => r.category === category) ?? {
      category,
      folder: "",
      extensions: [],
    };

  // Rules that say nothing are dropped rather than stored as empty rows.
  const put = (category: Category, patch: Partial<CategoryRule>) => {
    const next = { ...ruleFor(category), ...patch };
    const rest = rules.filter((r) => r.category !== category);
    const meaningful = next.folder.trim() !== "" || next.extensions.length > 0;
    onChange(meaningful ? [...rest, next] : rest);
  };

  const browseFor = async (category: Category) => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const dir = await open({
      directory: true,
      defaultPath: downloadDir || undefined,
      title: `Выберите папку для категории «${CATEGORY_LABELS[category]}»`,
    });
    if (typeof dir === "string") put(category, { folder: dir });
  };

  return (
    <div className="mt-3 rounded-lg border border-overlay/[0.06] divide-y divide-overlay/[0.06]">
      {CATEGORIES.map((category) => {
        const rule = ruleFor(category);
        return (
          <div
            key={category}
            className="flex items-center gap-2 px-2.5 py-2 flex-wrap"
          >
            <span className="text-xs text-ink-mid w-20 shrink-0">{CATEGORY_LABELS[category]}</span>
            <input
              value={rule.folder}
              placeholder={category}
              onChange={(e) => put(category, { folder: e.target.value })}
              title="Оставьте поле пустым, чтобы создать подпапку в папке загрузок. Полный путь может указывать на другой диск."
              className="flex-1 min-w-[150px] bg-overlay/[0.04] border border-control rounded-md text-xs text-ink px-2 py-1.5 outline-none focus:border-accent/50 transition-colors placeholder:text-ink-faint"
            />
            <button
              onClick={() => browseFor(category)}
              title="Обзор…"
              className="px-2 py-1.5 rounded-md bg-overlay/[0.06] border border-control text-ink-muted hover:text-ink hover:bg-overlay/[0.1] transition-colors"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
            <input
              value={rule.extensions.join(" ")}
              placeholder="доп. расширения"
              onChange={(e) =>
                put(category, {
                  // Accept "heic, .avif" and store HEIC AVIF.
                  extensions: e.target.value
                    .split(/[\s,;]+/)
                    .map((x) => x.replace(/^\./, "").toUpperCase())
                    .filter(Boolean),
                })
              }
              title="Расширения файлов для этой папки, например heic avif"
              className="w-28 bg-overlay/[0.04] border border-control rounded-md text-xs text-ink px-2 py-1.5 outline-none focus:border-accent/50 transition-colors placeholder:text-ink-faint uppercase placeholder:normal-case"
            />
          </div>
        );
      })}
    </div>
  );
}

function Field({
  icon: Icon,
  label,
  hint,
  children,
}: {
  icon: React.ElementType;
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  const q = useContext(SearchCtx);
  if (q && !`${label} ${hint}`.toLowerCase().includes(q)) return null;
  return (
    // A full-width row: what it is on the left, the control on the right.
    // Rows are split by hairlines, not boxed, so the page reads as one list.
    // Narrow content area (a tiled or small window): stack instead, so
    // neither column gets crushed. Keyed to the page container, not the
    // viewport, because the sidebar takes a fixed share of the width.
    <section className="grid grid-cols-1 @2xl/settings:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-10 gap-y-3 py-5 border-b border-overlay/[0.04] last:border-b-0">
      <div>
        <div className="flex items-center gap-2">
          <Icon className="w-3.5 h-3.5 text-ink-muted" />
          <span className="text-[13px] font-medium text-ink">{label}</span>
        </div>
        {hint && (
          <p className="text-[11px] text-ink-faint mt-1.5 leading-relaxed">{hint}</p>
        )}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

function ThemeField() {
  const theme = useThemeStore((s) => s.theme);
  const setLastError = useDownloadsStore((s) => s.setLastError);
  const [saving, setSaving] = useState(false);

  const change = async (value: Theme) => {
    setSaving(true);
    try {
      await saveTheme(value);
    } catch (error) {
      setLastError(`Не удалось сохранить тему. ${String(error)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Field icon={Palette} label="Тема оформления" hint="Автоматическая тема следует настройкам системы">
      <select
        aria-label="Тема оформления"
        value={theme}
        disabled={saving}
        onChange={(e) => void change(e.target.value as Theme)}
        className="w-full max-w-56 bg-raised border border-control rounded-lg text-sm text-ink px-3 py-2.5"
      >
        {Object.entries(THEME_LABELS).map(([value, label]) => (
          <option value={value} key={value}>{label}</option>
        ))}
      </select>
    </Field>
  );
}

function NumberInput({
  value,
  min,
  max,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <input
      type="number"
      value={value}
      min={min}
      max={max}
      onChange={(e) => {
        const v = parseInt(e.target.value, 10);
        if (!Number.isNaN(v)) onChange(Math.min(max, Math.max(min, v)));
      }}
      className="w-full bg-overlay/[0.04] border border-control rounded-lg text-sm text-ink px-3 py-2.5 outline-none focus:border-accent/50 transition-colors tabular-nums"
    />
  );
}
