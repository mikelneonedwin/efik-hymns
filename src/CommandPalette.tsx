import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Command } from "cmdk";
import { hymnsData } from "./hymnData";

interface CommandPaletteProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

const MAX_RESULTS = 3;

const WORD_PATTERN = /[a-z0-9]+(?:['’][a-z0-9]+)*/g;
const EXACT_WORD_SCORE = 1;
const PREFIX_WORD_SCORE = 0.75;
const FUZZY_WORD_SCORE = 0.5;
const FIRST_LINE_WEIGHT = 0.3;
const PHRASE_PREFIX_BONUS = 0.5;
const PHRASE_CONTAINS_BONUS = 0.35;
const PHRASE_BODY_BONUS = 0.2;

const hymnSources = import.meta.glob("./hymns/*.tsx", {
    query: "?raw",
    import: "default",
    eager: true,
}) as Record<string, string>;

function extractLyrics(source: string): string {
    return source
        .replace(/<h4[^>]*>[\s\S]*?<\/h4>/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function normalize(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function wordsOf(text: string): string[] {
    return (
        text
            .toLowerCase()
            .match(WORD_PATTERN)
            ?.map((w) => w.replace(/['’]/g, "")) ?? []
    );
}

function levenshtein(a: string, b: string): number {
    const m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = new Uint16Array(n + 1);
    let curr = new Uint16Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;

    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= n; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost
            );
        }
        [prev, curr] = [curr, prev];
    }
    return prev[n];
}

interface HymnEntry {
    hymn: (typeof hymnsData)[number];
    text: string;
    normFirstLine: string;
    normText: string;
    words: Set<string>;
    firstLineWords: Set<string>;
}

interface WordMatch {
    word: string;
    quality: number;
    postings: number[];
}

const entries: HymnEntry[] = hymnsData.map((hymn) => {
    const source = hymnSources[`./hymns/${hymn.number}.tsx`];
    const text = source ? extractLyrics(source) : hymn.firstLine;
    const normText = normalize(text);
    const normFirstLine = normalize(hymn.firstLine);
    const words = new Set(wordsOf(text));
    const firstLineWords = new Set(wordsOf(hymn.firstLine));
    return { hymn, text, normFirstLine, normText, words, firstLineWords };
});

const vocabulary = new Set<string>();
const postings = new Map<string, number[]>();
entries.forEach((entry, idx) => {
    entry.words.forEach((word) => {
        vocabulary.add(word);
        const list = postings.get(word);
        if (list) list.push(idx);
        else postings.set(word, [idx]);
    });
});

function findWordMatches(token: string): WordMatch[] {
    if (vocabulary.has(token)) {
        return [{ word: token, quality: EXACT_WORD_SCORE, postings: postings.get(token)! }];
    }

    const prefixMatches: WordMatch[] = [];
    for (const word of vocabulary) {
        if (word.startsWith(token) || (word.length >= 3 && token.startsWith(word))) {
            prefixMatches.push({ word, quality: PREFIX_WORD_SCORE, postings: postings.get(word)! });
        }
    }
    if (prefixMatches.length > 0) return prefixMatches;

    if (token.length < 4) return [];

    const fuzzyMatches: WordMatch[] = [];
    for (const word of vocabulary) {
        if (Math.abs(word.length - token.length) > 1) continue;
        if (levenshtein(token, word) <= 1) {
            fuzzyMatches.push({ word, quality: FUZZY_WORD_SCORE, postings: postings.get(word)! });
        }
    }
    return fuzzyMatches;
}

function searchHymns(query: string): HymnEntry[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    if (/^\d+$/.test(q)) {
        const exact = entries.filter((e) => e.hymn.number === Number(q));
        if (exact.length > 0) return exact;
        return entries
            .filter((e) => String(e.hymn.number).startsWith(q))
            .sort((a, b) => a.hymn.number - b.hymn.number)
            .slice(0, MAX_RESULTS);
    }

    const tokens = [
        ...new Set(
            (q.match(WORD_PATTERN) ?? [])
                .map((t) => t.replace(/['’]/g, ""))
                .filter((t) => t.length >= 2)
        ),
    ];
    if (tokens.length === 0) return [];

    const tokenMatches = tokens.map(findWordMatches);
    if (tokenMatches.some((m) => m.length === 0)) return [];

    const candidates = new Set<number>();
    tokenMatches.forEach((matches) => {
        matches.forEach((m) => m.postings.forEach((idx) => candidates.add(idx)));
    });

    const phrase = tokens.join("");

    const scored = [...candidates]
        .map((idx) => {
            const entry = entries[idx];
            let qualitySum = 0;
            let firstLineHits = 0;

            for (const matches of tokenMatches) {
                let best = 0;
                for (const m of matches) {
                    if (entry.words.has(m.word) && m.quality > best) {
                        best = m.quality;
                    }
                }
                if (best === 0) return null;
                qualitySum += best;
                if (matches.some((m) => m.quality === best && entry.firstLineWords.has(m.word))) {
                    firstLineHits++;
                }
            }

            let score = qualitySum / tokens.length + FIRST_LINE_WEIGHT * (firstLineHits / tokens.length);
            if (entry.normFirstLine.startsWith(phrase)) score += PHRASE_PREFIX_BONUS;
            else if (entry.normFirstLine.includes(phrase)) score += PHRASE_CONTAINS_BONUS;
            else if (entry.normText.includes(phrase)) score += PHRASE_BODY_BONUS;

            return { entry, score };
        })
        .filter((item): item is { entry: HymnEntry; score: number } => item !== null)
        .sort((a, b) => b.score - a.score || a.entry.hymn.number - b.entry.hymn.number)
        .slice(0, MAX_RESULTS);

    return scored.map((item) => item.entry);
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
    const navigate = useNavigate();
    const [search, setSearch] = useState("");

    useEffect(() => {
        if (!open) {
            setSearch("");
        }
    }, [open]);

    const filteredHymns = useMemo(() => {
        const trimmed = search.trim();
        if (!trimmed) {
            return hymnsData;
        }
        return searchHymns(trimmed).map((entry) => entry.hymn);
    }, [search]);

    if (!open) return null;

    function handleSelect(hymnNumber: number) {
        navigate(`/${hymnNumber}`);
        onOpenChange(false);
    }

    return (
        <div
            className="fixed inset-0 z-50 flex items-start justify-center pt-[5vh] bg-black/75 backdrop-blur-sm"
            onClick={() => onOpenChange(false)}
        >
            <div
                className="w-[90vw] max-w-[50rem] overflow-hidden rounded-[0.4rem] bg-white shadow-2xl border border-gray-200 text-left text-gray-900 leading-normal"
                onClick={(e) => e.stopPropagation()}
            >
                <Command
                    label="Search Hymns"
                    shouldFilter={false}
                    className="flex flex-col"
                >
                    <div className="flex items-center border-b border-gray-200 px-[0.6rem] py-[0.4rem]">
                        <svg
                            className="mr-[0.4rem] h-[0.7rem] w-[0.7rem] text-gray-400 shrink-0"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                        >
                            <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth="2"
                                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                            />
                        </svg>
                        <Command.Input
                            autoFocus
                            value={search}
                            onValueChange={setSearch}
                            placeholder="Search hymns by number or lyric..."
                            className="w-full bg-transparent !text-[0.6rem] text-gray-900 placeholder-gray-400 outline-none font-medium leading-none"
                        />
                    </div>

                    <Command.List className="max-h-[65vh] overflow-y-auto p-[0.3rem] scroll-smooth">
                        {filteredHymns.length === 0 ? (
                            <Command.Empty className="py-[0.8rem] text-center !text-[0.4rem] text-gray-500">
                                No hymns found.
                            </Command.Empty>
                        ) : (
                            <Command.Group>
                                {filteredHymns.map((hymn) => (
                                    <Command.Item
                                        key={hymn.number}
                                        value={`${hymn.number} ${hymn.firstLine}`}
                                        onSelect={() => handleSelect(hymn.number)}
                                        className="flex cursor-pointer items-center gap-[0.4rem] rounded-[0.2rem] px-[0.4rem] py-[0.3rem] !text-[0.45rem] text-gray-800 transition-colors aria-selected:bg-blue-600 aria-selected:text-white"
                                    >
                                        <span className="inline-flex min-w-[1.2rem] items-center justify-center rounded-[0.15rem] bg-gray-100 px-[0.25rem] py-[0.1rem] !text-[0.35rem] font-bold text-gray-700 aria-selected:bg-blue-500 aria-selected:text-white shrink-0">
                                            {hymn.number}
                                        </span>
                                        <span className="truncate font-medium">
                                            {hymn.firstLine}
                                        </span>
                                    </Command.Item>
                                ))}
                            </Command.Group>
                        )}
                    </Command.List>
                </Command>
            </div>
        </div>
    );
}
