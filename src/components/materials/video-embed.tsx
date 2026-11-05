"use client";

import { useEffect, useMemo, useRef } from "react";
import { trackVimeo, trackYouTube } from "@/lib/video-players";
import { browserStorage, embedUrlAt, loadResume, resumeKey } from "@/lib/video-resume";
import { useHydrated } from "@/lib/use-hydrated";

// 유튜브(nocookie)·Vimeo 임베드와 이어보기(ADR 0018 4·5절). iframe 주소는 서버가 정규화한 embedUrl 그대로다(CSP frame-src 세 호스트).
// studentId가 있으면(학생 화면) 이 기기의 저장 위치에서 이어 보고 재생 위치를 5초마다 저장한다. 없으면(교사 미리보기) 외부 스크립트도 불러오지 않는다.
// 저장소나 외부 API를 못 쓰면 이어보기만 없고 재생은 그대로다.

type Props = {
  /** material_files.id (저장 키의 일부) */
  fileId: string;
  title: string;
  provider: "youtube" | "vimeo";
  embedUrl: string;
  /** 학생 id. null이면 이어보기를 쓰지 않는다. */
  studentId: string | null;
};

export function VideoEmbed({ fileId, title, provider, embedUrl, studentId }: Props) {
  const hydrated = useHydrated();
  const frame = useRef<HTMLIFrameElement>(null);
  const resumes = studentId !== null;

  // 저장소는 브라우저에만 있으므로 하이드레이션 뒤에 한 번 읽는다(그 전에는 서버 렌더와 같은 빈 자리를 그린다). 이어보기 위치는 이 뒤로 다시 읽지 않는다.
  const target = useMemo(() => {
    if (!hydrated || studentId === null) return null;
    const storage = browserStorage();
    return storage ? { storage, key: resumeKey(studentId, fileId) } : null;
  }, [hydrated, studentId, fileId]);
  const startAt = useMemo(() => (target ? loadResume(target.storage, target.key) : null), [target]);
  const src = embedUrlAt(embedUrl, provider, startAt);

  useEffect(() => {
    const iframe = frame.current;
    if (!iframe || !target) return;
    let stop: (() => void) | null = null;
    let disposed = false;
    (provider === "youtube" ? trackYouTube : trackVimeo)(iframe, target).then(
      (cleanup) => {
        if (disposed) cleanup();
        else stop = cleanup;
      },
      (error: unknown) => console.warn("영상 이어보기를 쓸 수 없습니다(재생은 그대로입니다)", error), // 이어보기만 포기한다
    );
    return () => {
      disposed = true;
      stop?.();
    };
    // src가 아니라 target으로 건다: 같은 iframe에 한 번 붙는다.
  }, [provider, target]);

  // 학생 화면은 이어볼 위치를 읽은 뒤에 iframe을 그린다(위치가 바뀐 주소로 iframe이 다시 열리지 않게).
  if (resumes && !hydrated) return <div aria-hidden className="aspect-video w-full rounded border border-line bg-bg-subtle" />;
  return (
    <iframe
      ref={frame}
      src={src}
      title={title}
      data-testid="video-frame"
      allow="fullscreen; picture-in-picture; encrypted-media"
      allowFullScreen
      referrerPolicy="strict-origin-when-cross-origin"
      className="aspect-video w-full rounded border border-line bg-bg-subtle"
    />
  );
}
