# Liestro 백로그 티켓

주인님 지시 2026-12-24: 전부 오늘 안에 구현, 밤새서. 막히면 주인님께 말하지 말고 GPT·Claude와 소통해 풀고, 결정은 GPT 데이터에 박아 맥락으로 쓴다.

## LS-101 기억 도구
- 기억 전용 worker profile + memory.save/search 도구
- 검색 결과는 output-files 저장소에 넣고 outputRef 반환
- 완료: 승인된 save→search 왕복, 다른 profile 거부 테스트

## LS-102 서버 프로세스 골격
- 시작 시 selectSandbox, reconcile 시작+주기, SIGTERM 정리, fail-closed
- 완료: 시작→sandbox 실패 시 차단, reconcile 주기, 종료 정리 테스트

## LS-103 채팅 스트리밍 골격
- 토큰 스트림 인터페이스, 첫 토큰 목표, 결정론 정책 게이트 유지
- 완료: 스트림 순서·취소·오류 테스트

## LS-104 브라우저 플러그인 최소 실행
- 승인 없으면 거부, 세션 격리 계약 유지, 프롬프트 인젝션 방어
- 완료: 미승인 거부, 승인 후 mock 실행, 감사 기록 테스트

## LS-105 검증과 푸시
- server-core 전체 테스트, 타입 검사
- liestro 레포 푸시 (워크플로 파일 제외)
- 완료: 테스트 수와 커밋 해시 보고
