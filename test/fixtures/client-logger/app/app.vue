<script setup lang="ts">
import { createLogger } from '@mttzzz/nuxt-sentry/logger/client'
import { onMounted } from 'vue'

/*
 * Клиентский код приложения вызывает логгер так же, как у потребителя: через публичный subpath пакета. Без вызова сборщик
 * выбросил бы createLogger из сборки целиком, и тест нечего было бы проверять.
 */
const logger = createLogger('fixture-client-logger')

onMounted(() => {
  logger.warn('fixture-client-logger: страница смонтирована')
})
</script>

<template>
  <div>fixture-client-logger</div>
</template>
