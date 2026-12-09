-- 096: frecuencia "cada 2 meses" en admin_costs.
--
-- La recarga del chip Entel de la línea de WhatsApp se paga cada dos meses (Favio, 09-dic-2026).
-- Con solo 'monthly' el panel pedía la recarga todos los meses y sumaba S/3 al costo mensual en vez
-- de S/1.50. Es aditivo: ningún valor existente cambia.
--
-- Orden de despliegue: ESTA migración va antes del código. La webapp nueva acepta 'bimonthly' en el
-- formulario, y contra el enum viejo el UPDATE se rechaza.
alter type public.admin_cost_frequency add value if not exists 'bimonthly' after 'monthly';
