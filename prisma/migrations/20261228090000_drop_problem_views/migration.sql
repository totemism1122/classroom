-- ADR 0029: 학생의 문항 열람 기록을 저장하지 않는다. 운영 배포 전이라 옮길 자료가 없다(인덱스·외래 키·CHECK는 표와 함께 지워진다).
DROP TABLE "problem_views";
