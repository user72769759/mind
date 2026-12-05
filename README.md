# mind

생각을 카드로 놓고, 선으로 잇는 두 번째 두뇌.

## 쓰는 법

- **+** 또는 빈 곳 두 번 탭 → 새 생각 (글, 사진, 또는 둘 다)
- 카드 탭 → 열기 · 고치기 · 지우기
- 카드 열고 **잇기** → 이을 카드들을 차례로 탭 → **완료** (이미 이어진 카드를 다시 탭하면 선이 끊어짐)
- 카드 끌기 → 옮기기 / 빈 곳 끌기 → 둘러보기 / 핀치·휠 → 확대
- **찾기** → 맞는 카드만 또렷하게, Enter로 이동
- **···** → 전체 보기, 정리하기(자동 배치), 텍스트로 복사, 내보내기/가져오기(JSON)
- 단축키: `n` 새 생각, `/` 찾기, `⌘/Ctrl + Enter` 저장, `Esc` 닫기

## 저장

- 화면은 브라우저의 IndexedDB를 바로 씁니다 (빠르고, 오프라인에서도 동작).
- `config.js`에 Supabase 정보를 넣으면 비밀번호로 잠기고, 모든 기기가 같은 생각을 봅니다.
  바뀐 것은 대기열에 쌓였다가 올라가고, 앱으로 돌아올 때마다 새로 받아옵니다.
- `mind` 글자 옆 점: 비어 있으면 동기화 완료, 테두리만 있으면 올리는 중, 빨간색이면 연결 끊김.
- **···→ 잠그기**: 로그아웃하고 이 기기에 남은 데이터를 지웁니다.

### Supabase 설정 (한 번만)

1. SQL Editor에서 `supabase/schema.sql` 실행 (테이블, 보안 규칙, 비공개 사진 버킷)
2. Authentication → Users → **Add user**: 내 이메일과 비밀번호, Auto Confirm 체크
3. Authentication → Sign In / Providers → **Allow new users to sign up 끄기**
4. `config.js`에 Project URL, publishable key, 내 이메일 입력

## 배포 (Cloudflare Pages)

빌드 과정이 없는 정적 사이트입니다.

- Framework preset: None
- Build command: (비움)
- Build output directory: `/`
