# WaveFree 한국 라디오 (PWA 웹앱)

토스(Toss) 감성의 깔끔한 라이트 UI/UX로 만든 **한국 전용 인터넷 라디오 PWA**입니다.
지상파·FM(HLS `.m3u8`)부터 최신가요(K-POP) 인터넷 라디오, 즐겨찾기, 취침 타이머, 나만의 스트림 등록까지 별도 백엔드 없이 정적 호스팅으로 동작합니다.

## 파일 구성
- `index.html` — 메인 앱 (토스 스타일 UI + HLS.js 오디오 엔진 + PWA 설치 연동)
- `manifest.webmanifest` — PWA 앱 매니페스트 (홈 화면 설치·전체화면 실행)
- `sw.js` — Service Worker (앱 셸 캐싱, 실시간 오디오 스트림은 우회)
- `icons/` — 안드로이드·iOS용 PWA 앱 아이콘 (192px, 512px, Maskable)
- `vercel.json` — Vercel 배포용 Service Worker / Manifest 헤더 설정


## 모바일 PWA 앱으로 설치
   - **안드로이드 (Chrome)**: 배포된 주소 접속 → 상단 **앱 설치** 버튼 또는 브라우저 메뉴 → **홈 화면에 추가**
   - **아이폰 (Safari)**: 배포된 주소 접속 → 하단 **공유(□↑)** → **홈 화면에 추가**
