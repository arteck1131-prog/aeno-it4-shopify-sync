# Статус сборки — 28.11.2026

## Готово

- единый проект для UA и RO;
- раздельные store locks, credentials, locations и отчёты;
- ручной UA dry-run без записи;
- независимые RO inventory/retail dry-run без записи;
- UA price/stock planner с изоляцией ошибок;
- защита UA compare-at и скачков ≥25%;
- защита RO базовых и market promo prices;
- безопасные retries только для чтения;
- snapshots, receipts, post-read и rollback цен;
- неактивные шаблоны расписания;
- 21/21 unit tests, полный syntax check;
- проверен активный UA-склад в Shopify admin: `83305463882`.

## Не выполнялось

- репозиторий GitHub ещё не создан/не предоставлен;
- secrets не добавлены;
- GitHub Actions не запускались;
- ни одного обращения к live Shopify API из этой сборки не было;
- Windows Scheduler не отключался;
- production workflows не активированы.

## Блокер перед UA pilot/write

Нужны пять рабочих UA-исходников с компьютера отца для source parity review. Dry-run в GitHub можно готовить параллельно, но запись до сверки запрещена.

## Следующий внешний шаг

Предоставить URL закрытого корпоративного GitHub-репозитория либо создать его под владельцем организации. Затем загрузить проект, добавить secrets и выполнить оба ручных dry-run.
