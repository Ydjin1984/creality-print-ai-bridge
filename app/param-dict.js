// Словарь распространённых параметров OrcaSlicer / Creality Print
// (используется для человекочитаемых подписей и подсказок модели).

export const PARAM_DICT = {
  brim_type: {
    label: "Тип каймы",
    group: "others",
    groupLabel: "Прочее",
    type: "enum",
    values: {
      auto_brim: "Автоматич.",
      outer_only: "Кайма только снаружи",
      inner_only: "Кайма только изнутри",
      outer_and_inner: "Кайма снаружи и изнутри",
      no_brim: "Без каймы",
    },
  },
  brim_width: { label: "Ширина каймы", group: "others", groupLabel: "Прочее", unit: "mm" },
  brim_object_gap: { label: "Зазор каймы до объекта", group: "others", groupLabel: "Прочее", unit: "mm" },
  enable_support: { label: "Включить поддержку", group: "support", groupLabel: "Поддержки", type: "bool" },
  support_type: {
    label: "Тип",
    group: "support",
    groupLabel: "Поддержки",
    type: "enum",
    values: {
      "normal(auto)": "Обычная (авто)",
      "tree(auto)": "Древовидная (авто)",
    },
  },
  support_style: {
    label: "Стиль",
    group: "support",
    groupLabel: "Поддержки",
    type: "enum",
    values: {
      default: "По умолчанию",
      grid: "Сетка",
      snug: "Плотный",
      organic: "Органический",
      tree_slim: "Древовидная (тонкая)",
      tree_strong: "Древовидная (прочная)",
      tree_hybrid: "Древовидная гибридная",
    },
  },
  support_threshold_angle: { label: "Порог угла нависания", group: "support", groupLabel: "Поддержки", unit: "°" },
  support_on_build_plate_only: { label: "Только от стола", group: "support", groupLabel: "Поддержки", type: "bool" },
  support_top_z_distance: { label: "Зазор поддержки сверху", group: "support", groupLabel: "Поддержки", unit: "mm" },
  support_bottom_z_distance: { label: "Зазор поддержки снизу", group: "support", groupLabel: "Поддержки", unit: "mm" },
  support_interface_top_layers: { label: "Слоёв контактного слоя поддержки", group: "support", groupLabel: "Поддержки" },
  support_interface_bottom_layers: { label: "Слоёв нижнего контактного слоя", group: "support", groupLabel: "Поддержки" },
  support_object_xy_distance: { label: "Отступ поддержки от объекта", group: "support", groupLabel: "Поддержки", unit: "mm" },
  support_base_pattern: {
    label: "Шаблон основы поддержки",
    group: "support",
    groupLabel: "Поддержки",
    type: "enum",
    values: { default: "По умолчанию", grid: "Сетка", rectilinear: "Прямоугольный", honeycomb: "Соты", rectilinear_grid: "Прямоугольная сетка" },
  },
  layer_height: { label: "Высота слоя", group: "quality", groupLabel: "Качество", unit: "mm" },
  initial_layer_print_height: { label: "Высота первого слоя", group: "quality", groupLabel: "Качество", unit: "mm" },
  line_width: { label: "Ширина линии", group: "quality", groupLabel: "Качество", unit: "mm" },
  seam_position: {
    label: "Расположение шва",
    group: "quality",
    groupLabel: "Качество",
    type: "enum",
    values: {
      aligned: "Выровненный",
      nearest: "Ближайший",
      back: "Сзади",
      random: "Случайный",
    },
  },
  wall_loops: { label: "Количество стенок", group: "strength", groupLabel: "Прочность" },
  sparse_infill_density: { label: "Плотность заполнения", group: "strength", groupLabel: "Прочность", unit: "%" },
  sparse_infill_pattern: {
    label: "Шаблон заполнения",
    group: "strength",
    groupLabel: "Прочность",
    type: "enum",
    values: {
      grid: "Сетка",
      rectilinear: "Прямоугольный",
      gyroid: "Гироид",
      honeycomb: "Соты",
      triangles: "Треугольники",
      cubic: "Кубический",
      line: "Линии",
      crosshatch: "Перекрёстная штриховка",
    },
  },
  top_surface_pattern: {
    label: "Шаблон верхней поверхности",
    group: "quality",
    groupLabel: "Качество",
    type: "enum",
    values: { monotonic: "Монотонный", monotonicline: "Монотонные линии", rectilinear: "Прямоугольный", concentric: "Концентрический", "zig-zag": "Зигзаг" },
  },
  bottom_surface_pattern: {
    label: "Шаблон нижней поверхности",
    group: "quality",
    groupLabel: "Качество",
    type: "enum",
    values: { monotonic: "Монотонный", monotonicline: "Монотонные линии", rectilinear: "Прямоугольный", concentric: "Концентрический", "zig-zag": "Зигзаг" },
  },
  internal_solid_infill_pattern: {
    label: "Шаблон сплошного заполнения",
    group: "quality",
    groupLabel: "Качество",
    type: "enum",
    values: { monotonic: "Монотонный", monotonicline: "Монотонные линии", rectilinear: "Прямоугольный", concentric: "Концентрический", "zig-zag": "Зигзаг" },
  },
  top_shell_layers: { label: "Верхних сплошных слоёв", group: "strength", groupLabel: "Прочность" },
  bottom_shell_layers: { label: "Нижних сплошных слоёв", group: "strength", groupLabel: "Прочность" },
  outer_wall_speed: { label: "Скорость внешней стенки", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  inner_wall_speed: { label: "Скорость внутренней стенки", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  sparse_infill_speed: { label: "Скорость заполнения", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  support_speed: { label: "Скорость поддержки", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  enable_arc_fitting: { label: "Аппроксимация дугами", group: "quality", groupLabel: "Качество", type: "bool" },
  avoid_crossing_perimeters: { label: "Избегать пересечения периметров", group: "quality", groupLabel: "Качество", type: "bool" },
  reduce_crossing_wall: { label: "Меньше пересечений стенок", group: "quality", groupLabel: "Качество", type: "bool" },
  detect_overhang_wall: { label: "Замедлять нависания", group: "speed", groupLabel: "Скорость", type: "bool" },
  slow_down_for_layer_cooling: { label: "Замедлять охлаждение слоёв", group: "quality", groupLabel: "Качество", type: "bool" },
  elefant_foot_compensation: { label: "Компенсация «слоновьей ноги»", group: "quality", groupLabel: "Качество", unit: "mm" },
  elefant_foot_compensation_layers: { label: "Слоёв компенсации «слоновьей ноги»", group: "quality", groupLabel: "Качество" },
  initial_layer_line_width: { label: "Ширина линии первого слоя", group: "quality", groupLabel: "Качество", unit: "mm" },
  initial_layer_speed: { label: "Скорость первого слоя", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  nozzle_temperature: { label: "Температура сопла", group: "quality", groupLabel: "Качество", unit: "°C" },
  nozzle_temperature_initial_layer: { label: "Температура сопла первого слоя", group: "quality", groupLabel: "Качество", unit: "°C" },
  hot_plate_temp_initial_layer: { label: "Температура стола первого слоя", group: "quality", groupLabel: "Качество", unit: "°C" },
  retraction_length: { label: "Длина ретракта", group: "quality", groupLabel: "Качество", unit: "mm" },
  retraction_speed: { label: "Скорость ретракта", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  z_hop: { label: "Подъём Z при ретракте", group: "quality", groupLabel: "Качество", unit: "mm" },
  fan_max_speed: { label: "Макс. скорость вентилятора", group: "quality", groupLabel: "Качество", unit: "%" },
  fan_min_speed: { label: "Мин. скорость вентилятора", group: "quality", groupLabel: "Качество", unit: "%" },
  overhang_fan_speed: { label: "Скорость вентилятора на нависаниях", group: "quality", groupLabel: "Качество", unit: "%" },
  bridge_speed: { label: "Скорость мостов", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  bridge_flow: { label: "Поток мостов", group: "quality", groupLabel: "Качество" },
  top_surface_speed: { label: "Скорость верхней поверхности", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  internal_solid_infill_speed: { label: "Скорость сплошного заполнения", group: "speed", groupLabel: "Скорость", unit: "mm/s" },
  xy_contour_compensation: { label: "Компенсация контура XY", group: "quality", groupLabel: "Качество", unit: "mm" },
  xy_hole_compensation: { label: "Компенсация отверстий XY", group: "quality", groupLabel: "Качество", unit: "mm" },
  filament_flow_ratio: { label: "Коэффициент потока", group: "quality", groupLabel: "Качество" },
  print_flow_ratio: { label: "Коэффициент потока печати", group: "quality", groupLabel: "Качество" },
  enable_overhang_speed: { label: "Замедление на нависаниях", group: "speed", groupLabel: "Скорость", type: "bool" },

};

const LABEL_OVERRIDES = {
  supportOnBuildPlateOnly: "Только от стола",
  "brim_type.outer_only": "Кайма только снаружи",
};

export function getParamMeta(key) {
  return PARAM_DICT[key] || null;
}

export function rawToDisplay(key, raw, enabledLabel = "Включено", disabledLabel = "Отключено") {
  if (raw === undefined || raw === null || raw === "") return "—";
  const meta = PARAM_DICT[key];
  const s = String(raw).trim();
  if (meta && meta.type === "bool") {
    const low = s.toLowerCase();
    if (["1", "true", "yes", "on"].includes(low)) return enabledLabel;
    if (["0", "false", "no", "off"].includes(low)) return disabledLabel;
  }
  if (meta && meta.values && Object.prototype.hasOwnProperty.call(meta.values, s)) {
    return meta.values[s];
  }
  if (meta && meta.unit && /^-?\d+(?:\.\d+)?$/.test(s)) {
    return `${s} ${meta.unit}`;
  }
  return s;
}

export function displayToRaw(key, value) {
  const meta = PARAM_DICT[key];
  if (!meta) return value;
  const s = String(value ?? "").trim();
  if (meta.type === "bool") {
    const low = s.toLowerCase();
    if (["включено", "вкл", "да", "true", "1", "on", "yes", "enabled"].includes(low)) return "1";
    if (["отключено", "выкл", "нет", "false", "0", "off", "no", "disabled"].includes(low)) return "0";
  }
  if (meta.values) {
    if (Object.prototype.hasOwnProperty.call(meta.values, s)) return s;
    for (const [raw, label] of Object.entries(meta.values)) {
      if (label.toLowerCase() === s.toLowerCase()) return raw;
    }
  }
  // снять единицы измерения mm / ° / % / mm/s
  if (meta.unit) {
    const re = new RegExp(`^\\s*(-?\\d+(?:\\.\\d+)?)\\s*(?:${meta.unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})?\\s*$`);
    const m = s.match(re);
    if (m) return m[1];
  }
  return value;
}

export function paramGroupLabel(key) {
  const meta = PARAM_DICT[key];
  return meta
    ? { key: meta.group || "others", label: meta.groupLabel || "Прочее" }
    : { key: "others", label: "Прочее" };
}

export { LABEL_OVERRIDES };
