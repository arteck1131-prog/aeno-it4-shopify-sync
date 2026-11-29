# Статус сборки — 29.11.2026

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
- сверка с действующими локальными исходниками UA и RO по пакету `AENO_SOURCE_PARITY_20261129-140100.zip`;
- защита UA ручных промо-тегов и активных targeted/automatic discounts;
- строгая нормализация денежных значений и точное сопоставление WIC/SKU без смены регистра;
- 24/24 unit tests, полный syntax check;
- проверен активный UA-склад в Shopify admin: `83305463882`.

## Не выполнялось

- репозиторий GitHub создан: `arteck1131-prog/aeno-it4-shopify-sync`;
- secrets не добавлены;
- GitHub Actions не запускались;
- ни одного обращения к live Shopify API из этой сборки не было;
- Windows Scheduler не отключался;
- production workflows не активированы.

## Блокер перед UA price pilot/write

Локальная UA-версия хранит ценовой baseline на постоянном диске. Одноразовый GitHub runner такого диска не имеет. До автоматической записи цен нужно выбрать долговечное хранилище baseline либо обязательный сверенный plan для каждого ценового запуска. Read-only dry-run это не блокирует.

## Следующий внешний шаг

Опубликовать проверенные изменения в закрытый репозиторий, добавить secrets только в environments и выполнить оба ручных dry-run. Writer variables остаются `false`; локальные Windows-задачи продолжают работать до отдельного cutover.
