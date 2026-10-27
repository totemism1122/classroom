# 0003 영상은 유튜브·Vimeo 링크 임베드 (2026-10-27)
결정: 서버 mp4 업로드·ffmpeg 변환 대신 유튜브(일부 공개)·Vimeo 링크를 youtube-nocookie 도메인으로 임베드. ffmpeg 경로는 예비.
이유: VPS 디스크·대역폭 부담 제거, 전 기기 재생 보장.
결과: material_files.kind=video_link, external_url만 저장. 추천 영상은 rel=0으로 최소화.
